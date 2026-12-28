import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import { existsSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VideoInfoDto, FormatDto } from '../downloader/dto/video-info.dto';

const execFileAsync = promisify(execFile);

/**
 * YouTube требует решать JS-проверки, иначе отдаёт HTTP 403 при скачивании.
 * yt-dlp по умолчанию ищет только deno, а в образе есть node — включаем его.
 *
 * Клиент visionos отключён: его ссылки периодически отвечают 403
 * (https://github.com/yt-dlp/yt-dlp/issues/18323).
 */
const YOUTUBE_ARGS = [
  '--js-runtimes',
  'node',
  '--extractor-args',
  'youtube:player_client=default,-visionos',
];

const YOUTUBE_EXTRACTOR = 'Youtube';

/** Ссылки YouTube живут около 6 часов — берём анализ с большим запасом */
const ANALYSIS_MAX_AGE_MS = 60 * 60 * 1000;

const DOWNLOAD_FAILED_MESSAGE = 'Ошибка при скачивании файла';

@Injectable()
export class YtdlpService implements OnModuleInit {
  private readonly logger = new Logger(YtdlpService.name);
  private readonly ytdlpPath: string;
  private readonly cookiesPath: string;
  private readonly downloadsDir: string;
  private readonly analyzeTimeoutMs: number;
  private readonly downloadTimeoutMs: number;

  /**
   * Путь к кукам, который реально передаётся в yt-dlp: writable-копия
   * исходного файла. null — кук нет, работаем без них. См. prepareCookies().
   */
  private cookiesArg: string | null = null;

  constructor(private config: ConfigService) {
    this.ytdlpPath = this.config.get<string>('YTDLP_PATH') || 'yt-dlp';
    this.cookiesPath =
      this.config.get<string>('COOKIES_PATH') || './youtube_cookies.txt';
    this.downloadsDir =
      this.config.get<string>('DOWNLOADS_DIR') || './downloads';

    // Таймауты были зашиты числами в коде. Под нагрузкой их приходится
    // крутить (медленный канал, тяжёлые ролики) — теперь это переменные
    // окружения, а не пересборка образа.
    this.analyzeTimeoutMs =
      this.config.get<number>('YTDLP_ANALYZE_TIMEOUT_MS') ?? 30_000;
    this.downloadTimeoutMs =
      this.config.get<number>('YTDLP_DOWNLOAD_TIMEOUT_MS') ?? 10 * 60 * 1000;
  }

  onModuleInit() {
    this.prepareCookies();
  }

  /**
   * 0️⃣ ПОДГОТОВКА КУК
   *
   * yt-dlp в конце каждого запуска ПЕРЕЗАПИСЫВАЕТ cookie-файл (save_cookies()
   * в YoutubeDL.close()) — сохраняет обновлённые сессионные куки. А файл
   * примонтирован в контейнер как :ro, поэтому запуск падал с
   * `OSError: [Errno 30] Read-only file system` уже ПОСЛЕ выдачи JSON:
   * stdout корректный, но код возврата 1 — и execFile отбрасывал результат.
   * Ломался анализ любой ссылки, не только Instagram.
   *
   * Поэтому отдаём yt-dlp одноразовую копию во временном каталоге: исходный
   * файл остаётся неприкосновенным, а копия у каждого процесса своя — два
   * воркера не портят куки друг другу параллельной записью.
   */
  private prepareCookies(): void {
    if (!existsSync(this.cookiesPath)) {
      this.logger.warn(`⚠️ Куки не найдены: ${this.cookiesPath}`);
      return;
    }

    try {
      const dest = path.join(os.tmpdir(), `ytdlp-cookies-${process.pid}.txt`);
      fs.copyFileSync(this.cookiesPath, dest);
      this.cookiesArg = dest;
      this.logger.log(`🍪 Куки скопированы для yt-dlp: ${dest}`);
    } catch (error: any) {
      // Работаем без кук: публичные ссылки скачаются, приватные — нет.
      // Это лучше, чем падать на каждом запросе.
      this.logger.error(
        `❌ Не удалось подготовить куки (${error.message}) — работаю без них`,
      );
    }
  }

  /**
   * 1️⃣ ПОЛУЧЕНИЕ ИНФОРМАЦИИ О ВИДЕО
   */
  async getVideoInfo(url: string): Promise<VideoInfoDto> {
    this.logger.log(`🔍 Анализ: ${url}`);

    try {
      const args = [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        ...YOUTUBE_ARGS,
        '--socket-timeout',
        '10',
        url,
      ];

      if (this.cookiesArg) {
        args.unshift('--cookies', this.cookiesArg);
      }

      // ⚠️ execFile (не exec) — аргументы передаются массивом, без интерпретации
      // shell. Это исключает command injection через URL пользователя.
      const { stdout } = await execFileAsync(this.ytdlpPath, args, {
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        timeout: this.analyzeTimeoutMs,
      });

      const data = JSON.parse(stdout);

      if (data.extractor_key === YOUTUBE_EXTRACTOR && data.webpage_url) {
        await this.saveAnalysis(data.webpage_url, stdout);
      }

      let formats = data.formats || [];
      let directUrl = this.findProgressiveUrl(formats);
      let thumbnail = data.thumbnail || '';
      let duration = data.duration || 0;
      let width = data.width || 0;
      let height = data.height || 0;
      let uploader = data.uploader || data.channel || 'Unknown';

      let entries: any[] | undefined = undefined;

      if (
        data._type === 'playlist' &&
        data.entries &&
        data.entries.length > 0
      ) {
        const entry = data.entries[0];
        thumbnail = entry.thumbnail || entry.thumbnails?.[0]?.url || thumbnail;
        duration = entry.duration || duration;
        width = entry.width || width;
        height = entry.height || height;
        uploader =
          entry.uploader || entry.channel || data.playlist_uploader || uploader;

        if (entry.formats && entry.formats.length > 0) {
          formats = entry.formats;
        } else if (entry.url) {
          formats = [
            {
              format_id: entry.format_id || 'best',
              url: entry.url,
              ext: entry.ext || 'mp4',
              width: entry.width,
              height: entry.height,
              vcodec: entry.vcodec || 'h264',
              acodec: entry.acodec || 'aac',
              filesize: entry.filesize || entry.filesize_approx || 0,
            },
          ];
        }
        directUrl = this.findProgressiveUrl(formats) || entry.url;

        // Map all entries in the playlist (filtering to only include video entries)
        entries = data.entries
          .filter((ent: any) => {
            const ext = (ent.ext || '').toLowerCase();
            const entUrl = (ent.url || '').toLowerCase();
            return ext === 'mp4' || entUrl.includes('.mp4');
          })
          .map((ent: any) => {
            let entFormats = ent.formats || [];
            if (!entFormats.length && ent.url) {
              entFormats = [
                {
                  format_id: ent.format_id || 'best',
                  url: ent.url,
                  ext: ent.ext || 'mp4',
                  width: ent.width,
                  height: ent.height,
                  vcodec: ent.vcodec || 'h264',
                  acodec: ent.acodec || 'aac',
                  filesize: ent.filesize || ent.filesize_approx || 0,
                },
              ];
            }
            return {
              id: ent.id,
              url: ent.url || url,
              title: this.sanitizeFilename(ent.title || data.title || 'Video'),
              uploader:
                ent.uploader ||
                ent.channel ||
                data.playlist_uploader ||
                uploader,
              duration: ent.duration || 0,
              viewCount: ent.view_count || 0,
              likeCount: ent.like_count || 0,
              uploadDate: ent.upload_date || '',
              thumbnail: ent.thumbnail || ent.thumbnails?.[0]?.url || '',
              width: ent.width || 0,
              height: ent.height || 0,
              directUrl: this.findProgressiveUrl(entFormats) || ent.url,
              formats: this.getBestFormats(entFormats),
            };
          });
      }

      return {
        id: data.id,
        url: data.webpage_url || url,
        title: this.sanitizeFilename(data.title || data.id || 'Video'),
        uploader: uploader,
        duration: duration,
        viewCount: data.view_count || 0,
        likeCount: data.like_count || 0,
        uploadDate: data.upload_date || '',
        thumbnail: thumbnail,
        width: width,
        height: height,
        directUrl: directUrl,
        formats: this.getBestFormats(formats),
        entries: entries,
      };
    } catch (error: any) {
      // Пробрасываем реальный текст ошибки yt-dlp, чтобы вызывающий код мог
      // показать понятное сообщение (приватное видео, возрастное ограничение и т.д.)
      const details: string = error.stderr || error.message || '';
      this.logger.error(`❌ Ошибка getVideoInfo: ${this.explainError(details)}`);
      throw new Error(details || 'Видео недоступно или ссылка неверна.');
    }
  }

  /**
   * 1.3️⃣ АНАЛИЗ ДЛЯ ПОВТОРНОГО ИСПОЛЬЗОВАНИЯ
   *
   * Повторный разбор ссылки при скачивании (вместе с JS-проверкой) стоит 3-4
   * секунды. Папка загрузок общая для воркеров, а старые файлы из неё убирает
   * DownloadsCleanupService.
   */
  private analysisPath(url: string): string {
    const key = createHash('sha256').update(url).digest('hex');
    return path.resolve(this.downloadsDir, `analysis-${key}.json`);
  }

  private async saveAnalysis(url: string, json: string): Promise<void> {
    const target = this.analysisPath(url);
    const temp = `${target}.${randomUUID()}.tmp`;

    try {
      // Через rename: другой воркер не должен прочитать недописанный файл
      await fs.promises.writeFile(temp, json, 'utf8');
      await fs.promises.rename(temp, target);
    } catch (error: any) {
      this.logger.warn(`⚠️ Анализ не сохранён: ${error.message}`);
    }
  }

  private async findFreshAnalysis(url: string): Promise<string | null> {
    const file = this.analysisPath(url);

    try {
      const { mtimeMs } = await fs.promises.stat(file);
      return Date.now() - mtimeMs < ANALYSIS_MAX_AGE_MS ? file : null;
    } catch {
      // Файла нет — обычный случай для всего, кроме YouTube
      return null;
    }
  }

  /**
   * 1.4️⃣ СУТЬ ОШИБКИ yt-dlp ДЛЯ ЛОГА
   *
   * Раньше в лог уходили первые 500 символов stderr. У Python-traceback это
   * всегда «Traceback (most recent call last)» и шапка вызовов, а настоящая
   * причина — в последней строке, и она обрезалась. Ищем строку yt-dlp
   * «ERROR: ...», а если её нет (упало исключением) — берём хвост.
   */
  private explainError(stderr: string): string {
    const lines = stderr
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const explicit = lines.find((l) => l.startsWith('ERROR:'));
    const cause = explicit || lines[lines.length - 1] || 'нет вывода';

    return cause.substring(0, 500);
  }

  /**
   * 1.5️⃣ ПРЯМАЯ ССЫЛКА НА ГОТОВЫЙ ФАЙЛ (для URL-direct)
   *
   * Прогрессивный (муксированный) формат — единственный, где видео и звук уже
   * в одном файле. У Instagram это формат с id «2»: и vcodec, и acodec там
   * undefined (а не 'none', как у DASH-дорожек). Именно его серверы Telegram
   * могут скачать сами по ссылке, минуя наш сервер. Возвращаем его url или null.
   */
  private findProgressiveUrl(formats: any[]): string | undefined {
    const progressive = formats.find(
      (f) =>
        f.url &&
        f.vcodec !== 'none' &&
        f.acodec !== 'none' &&
        f.protocol !== 'm3u8' &&
        f.protocol !== 'm3u8_native',
    );
    return progressive?.url || undefined;
  }

  /**
   * 2️⃣ ФИЛЬТРАЦИЯ ФОРМАТОВ (Улучшенная)
   */
  private getBestFormats(formats: any[]): FormatDto[] {
    const videoFormats = new Map<number, FormatDto>();
    const audioFormats: FormatDto[] = [];

    formats.forEach((f) => {
      const vcodec = f.vcodec ?? '';
      const acodec = f.acodec ?? '';
      const size = f.filesize ?? f.filesize_approx ?? 0;
      const tbr = f.tbr ?? 0;
      const height = f.height ?? 0;
      const ext = f.ext ?? '';

      // hasVideo — есть height И vcodec не 'none' (или vcodec пустой но есть height)
      const hasVideo = height > 0 && vcodec !== 'none';
      const hasAudio = acodec !== '' && acodec !== 'none';

      // 🎵 АУДИО
      if (!hasVideo && hasAudio) {
        const isNative =
          ext === 'm4a' ||
          ext === 'mp3' ||
          acodec.includes('mp4a') ||
          acodec.includes('aac');
        audioFormats.push({
          formatId: f.format_id,
          ext: isNative ? 'm4a' : ext || 'webm',
          resolution: 'audio',
          filesize: size,
          quality: tbr,
          hasAudio: true,
          vcodec: null,
        });
        return;
      }

      // 🎬 ВИДЕО
      if (!hasVideo || height < 144) return;

      const existing = videoFormats.get(height);
      const score = size || tbr * 1000;
      const existingScore = existing
        ? existing.filesize || existing.quality * 1000
        : -1;

      // Берём лучший по score для каждого разрешения
      if (!existing || score > existingScore) {
        videoFormats.set(height, {
          formatId: f.format_id,
          ext: 'mp4',
          resolution: `${height}p`,
          filesize: size,
          quality: height,
          hasAudio: hasAudio,
          vcodec: vcodec || 'unknown',
        });
      }
    });

    const sortedVideos = Array.from(videoFormats.values()).sort(
      (a, b) => b.quality - a.quality,
    );

    const bestAudio = audioFormats.sort((a, b) => {
      const aIsM4a = a.ext === 'm4a';
      const bIsM4a = b.ext === 'm4a';
      if (aIsM4a && !bIsM4a) return -1;
      if (!aIsM4a && bIsM4a) return 1;
      return b.quality - a.quality;
    })[0];
    if (bestAudio) sortedVideos.push(bestAudio);

    this.logger.debug(
      `✅ Итого форматов: ${sortedVideos.length} | ${sortedVideos.map((f) => f.resolution).join(', ')}`,
    );

    return sortedVideos;
  }

  /**
   * 3️⃣ СКАЧИВАНИЕ С ОПТИМИЗАЦИЕЙ ДЛЯ СТРИМИНГА
   */
  async downloadVideo(
    url: string,
    formatId: string,
    outputPath: string,
    isAudio: boolean,
    onProgress: (progress: number) => void,
  ): Promise<string> {
    const analysisFile = await this.findFreshAnalysis(url);

    if (analysisFile) {
      try {
        return await this.runDownload(
          url,
          formatId,
          outputPath,
          isAudio,
          onProgress,
          analysisFile,
        );
      } catch (error: any) {
        // Таймаут не повторяем: вторая попытка удвоила бы время в очереди
        if (error.message !== DOWNLOAD_FAILED_MESSAGE) throw error;

        this.logger.warn(
          '⚠️ По сохранённому анализу не скачалось — разбираю ссылку заново',
        );
        await fs.promises.rm(analysisFile, { force: true });
      }
    }

    return this.runDownload(url, formatId, outputPath, isAudio, onProgress);
  }

  private runDownload(
    url: string,
    formatId: string,
    outputPath: string,
    isAudio: boolean,
    onProgress: (progress: number) => void,
    analysisFile?: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      this.logger.log(`🚀 Загрузка: ${url} | Format: ${formatId}`);

      const outputPathBase = outputPath.replace(/\.(mp4|m4a|webm)$/, '');

      const args = [
        ...(analysisFile ? ['--load-info-json', analysisFile] : [url]),
        '--no-playlist',
        '--no-mtime',
        ...YOUTUBE_ARGS,
        '--restrict-filenames',
        '--output',
        `${outputPathBase}.%(ext)s`,
        '--newline',
        '--progress-template',
        '%(progress._percent_str)s',
      ];

      if (this.cookiesArg) {
        args.push('--cookies', this.cookiesArg);
      }

      if (isAudio) {
        args.push('-f', formatId || 'bestaudio/best');
        args.push('-x');
        args.push('--audio-format', 'm4a');
        args.push('--write-thumbnail');
        args.push('--convert-thumbnail', 'jpg');
      } else {
        // 🍏 iPhone проигрывает только H.264 (avc1) + AAC. VP9/AV1 на айфоне
        // дают «звук есть, обложка есть, картинки нет». --format-sort заставляет
        // yt-dlp среди равных по качеству форматов предпочитать H.264/AAC.
        // Если formatId уже содержит готовый селектор ('+' или 'best',
        // как в прямом скачивании) — используем его как есть, иначе достраиваем.
        const hasSelector = /\+|best/.test(formatId);
        args.push('-f', hasSelector ? formatId : `${formatId}+bestaudio/best`);
        args.push('-S', 'vcodec:h264,acodec:aac');
        args.push('--merge-output-format', 'mp4');
        args.push('--ppa', 'ffmpeg:-movflags +faststart');
        args.push('--write-thumbnail');
        args.push('--convert-thumbnail', 'jpg');
      }

      const child = spawn(this.ytdlpPath, args, {
        windowsHide: true,
      });

      // ⏱️ Защита от зависших загрузок: процесс, который не укладывается в
      // таймаут, убиваем — иначе он держит слот очереди бесконечно
      let settled = false;
      const timeoutMinutes = Math.round(this.downloadTimeoutMs / 60_000);
      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.logger.error('❌ Таймаут скачивания — убиваю процесс yt-dlp');
        child.kill('SIGKILL');
        reject(
          new Error(`Таймаут скачивания (превышено ${timeoutMinutes} мин)`),
        );
      }, this.downloadTimeoutMs);

      let lastProgress = 0;
      let detectedFilename: string | null = null;

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();

        const mergeMatch = text.match(/Merging formats into "(.+?)"/);
        if (mergeMatch) detectedFilename = mergeMatch[1];

        const destMatch = text.match(/Destination: (.+?)$/m);
        if (destMatch) detectedFilename = destMatch[1].trim();

        const percentMatch = text.match(/(\d+\.?\d*)%/);
        if (percentMatch) {
          const percent = parseFloat(percentMatch[1]);
          if (
            !isNaN(percent) &&
            (percent - lastProgress >= 5 || percent >= 99)
          ) {
            onProgress(percent);
            lastProgress = percent;
            this.logger.debug(`Загрузка: ${percent}%`);
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        if (text.toLowerCase().includes('error')) {
          this.logger.warn(`⚠️ yt-dlp: ${text.substring(0, 200)}`);
        }
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);

        if (code === 0) {
          const finalExt = isAudio ? '.m4a' : '.mp4';
          const finalPath = detectedFilename || `${outputPathBase}${finalExt}`;

          this.logger.log(`✅ Готово: ${finalPath}`);
          resolve(finalPath);
        } else {
          this.logger.error(`❌ yt-dlp код ошибки: ${code}`);
          reject(new Error(DOWNLOAD_FAILED_MESSAGE));
        }
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        this.logger.error(`❌ Ошибка процесса: ${err.message}`);
        reject(err);
      });
    });
  }

  /**
   * 4️⃣ ГЕНЕРАЦИЯ ПРЕВЬЮ (НОВОЕ!)
   */
  async generateThumbnail(videoPath: string): Promise<string | null> {
    try {
      const thumbPath = videoPath.replace(/\.\w+$/, '.jpg');

      this.logger.debug(`🖼️ Генерация превью: ${thumbPath}`);

      // execFile, а не exec: путь к файлу содержит название ролика с чужой
      // площадки. В строке для shell кавычка или $() в заголовке превращались
      // бы в исполняемую команду — это было единственное место в проекте,
      // где внешние данные попадали в шелл.
      await execFileAsync(
        'ffmpeg',
        [
          '-ss',
          '00:00:01',
          '-i',
          videoPath,
          '-vframes',
          '1',
          '-vf',
          'scale=320:-1',
          '-y',
          thumbPath,
        ],
        { timeout: 15000, windowsHide: true },
      ).catch(() => null);

      if (existsSync(thumbPath)) {
        return thumbPath;
      }

      return null;
    } catch (error: any) {
      this.logger.warn(`⚠️ Не удалось создать превью: ${error.message}`);
      return null;
    }
  }

  getThumbnailPath(videoPath: string): string | null {
    const thumbPath = videoPath.replace(/\.\w+$/, '.jpg');
    return existsSync(thumbPath) ? thumbPath : null;
  }

  /**
   * 5️⃣ СОВМЕСТИМОСТЬ С iPhone
   *
   * iOS проигрывает видео только аппаратным декодером: H.264 (avc1) 8-бит
   * yuv420p, профиль не выше High, + аудио AAC. Если поток в VP9/AV1/HEVC,
   * либо H.264 с 10-битным/4:2:2/4:4:4 цветом — на айфоне «звук есть, кадр
   * замирает». Проверяем файл через ffprobe и перекодируем ТОЛЬКО если он
   * несовместим (чтобы не жечь CPU на уже корректных видео).
   *
   * Возвращает путь к совместимому файлу (тот же, если перекод не нужен).
   */
  async ensureIphoneCompatible(videoPath: string): Promise<string> {
    try {
      // Узнаём кодек, пиксельный формат и профиль видеопотока
      const { stdout } = await execFileAsync('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,pix_fmt,profile',
        '-of',
        'json',
        videoPath,
      ]);

      const info = JSON.parse(stdout);
      const stream = info?.streams?.[0] ?? {};
      const codec = String(stream.codec_name || '').toLowerCase();
      const pixFmt = String(stream.pix_fmt || '').toLowerCase();
      const profile = String(stream.profile || '').toLowerCase();

      // 10-битные/4:2:2/4:4:4 профили H.264 айфон не декодирует
      const badProfile =
        profile.includes('10') ||
        profile.includes('4:2:2') ||
        profile.includes('4:4:4');

      const isCompatible =
        codec === 'h264' && pixFmt === 'yuv420p' && !badProfile;

      if (isCompatible) {
        this.logger.debug(
          `🍏 Видео уже совместимо (h264/${pixFmt}/${profile}), перекод не нужен`,
        );
        return videoPath;
      }

      this.logger.log(
        `🔄 Перекодирую для iPhone (было: ${codec}/${pixFmt}/${profile})`,
      );

      const fixedPath = videoPath.replace(/\.mp4$/i, '') + '_ios.mp4';

      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          videoPath,
          '-c:v',
          'libx264',
          '-profile:v',
          'high',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          fixedPath,
        ],
        { timeout: 5 * 60 * 1000 },
      );

      if (existsSync(fixedPath)) {
        // Заменяем исходник перекодированным «на месте» — путь к файлу не
        // меняется, поэтому превью (.jpg), кеш и загрузка работают как прежде
        await this.safeDelete(videoPath);
        fs.renameSync(fixedPath, videoPath);
        this.logger.log(`✅ Перекод готов: ${videoPath}`);
        return videoPath;
      }

      this.logger.warn('⚠️ Перекод не создал файл — отдаю оригинал');
      return videoPath;
    } catch (error: any) {
      // При любой ошибке ffprobe/ffmpeg не валим загрузку — отдаём оригинал
      this.logger.warn(
        `⚠️ Проверка совместимости не удалась: ${error.message}`,
      );
      return videoPath;
    }
  }

  /**
   * 6️⃣ ОЧИСТКА ИМЕНИ ФАЙЛА
   */
  private sanitizeFilename(filename: string): string {
    return filename.substring(0, 100); // Макс 100 символов
    //.replace(/[<>:"/\\|?*]/g, '_') // Запрещенные символы
    //.replace(/\s+/g, '_') // Пробелы -> _
  }

  /**
   * 7️⃣ БЕЗОПАСНОЕ УДАЛЕНИЕ ФАЙЛА
   */
  async safeDelete(filePath: string): Promise<void> {
    try {
      // Асинхронное удаление вместо unlinkSync: метод вызывается из воркера,
      // который в этот момент обслуживает другие загрузки — блокировать
      // event loop ради удаления файла незачем
      await fs.promises.unlink(filePath);
      this.logger.debug(`🗑️ Удалён: ${filePath}`);
    } catch (error: any) {
      // ENOENT — файла и так нет, это ожидаемый исход, а не проблема
      if (error.code !== 'ENOENT') {
        this.logger.warn(`⚠️ Не удалось удалить ${filePath}: ${error.message}`);
      }
    }
  }
}
