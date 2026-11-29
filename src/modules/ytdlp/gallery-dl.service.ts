import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const execFileAsync = promisify(execFile);

const DEFAULT_GALLERY_DL_BINARY = 'gallery-dl';
const DEFAULT_DOWNLOADS_DIR = './downloads';
const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const TMP_DIR_PREFIX = 'gallery-';
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const STDERR_ERROR_MAX_LENGTH = 500;

export interface GalleryDownload {
  /** Уникальная папка запроса — вызывающий код обязан удалить её через removeDir() */
  dir: string;
  /** Скачанные картинки в порядке имён файлов */
  files: string[];
}

/**
 * Запасной путь для Instagram: yt-dlp умеет только видео, а у фото-постов и
 * каруселей из одних картинок отвечает «No video formats found».
 * gallery-dl такие посты скачивает.
 */
@Injectable()
export class GalleryDlService implements OnModuleInit {
  private readonly logger = new Logger(GalleryDlService.name);
  private readonly binaryPath: string;
  private readonly cookiesPath: string;
  private readonly downloadsDir: string;
  private readonly timeoutMs: number;

  /** Writable-копия кук во временном каталоге; null — работаем без кук */
  private cookiesArg: string | null = null;

  constructor(private readonly config: ConfigService) {
    this.binaryPath =
      this.config.get<string>('GALLERY_DL_PATH') || DEFAULT_GALLERY_DL_BINARY;
    this.cookiesPath =
      this.config.get<string>('COOKIES_PATH') || './youtube_cookies.txt';
    this.downloadsDir =
      this.config.get<string>('DOWNLOADS_DIR') || DEFAULT_DOWNLOADS_DIR;
    // Переменные окружения приходят строкой — без Number() execFile получил бы "120000"
    this.timeoutMs =
      Number(this.config.get<string>('GALLERY_DL_TIMEOUT_MS')) ||
      DEFAULT_TIMEOUT_MS;
  }

  onModuleInit() {
    this.prepareCookies();
  }

  /**
   * Куки в проекте смонтированы как :ro, поэтому, как и для yt-dlp, отдаём
   * инструменту одноразовую копию, а не исходный файл.
   */
  private prepareCookies(): void {
    if (!fs.existsSync(this.cookiesPath)) {
      this.logger.warn(`⚠️ Куки не найдены: ${this.cookiesPath}`);
      return;
    }

    try {
      const dest = path.join(
        os.tmpdir(),
        `gallery-dl-cookies-${process.pid}.txt`,
      );
      fs.copyFileSync(this.cookiesPath, dest);
      this.cookiesArg = dest;
    } catch (error: any) {
      // Публичные посты скачаются и без кук — не валим запуск
      this.logger.error(
        `❌ Не удалось подготовить куки (${error.message}) — работаю без них`,
      );
    }
  }

  /**
   * Скачать все картинки поста в отдельную папку.
   * Ошибка gallery-dl пробрасывается с текстом stderr; папка при этом чистится.
   */
  async downloadImages(url: string): Promise<GalleryDownload> {
    this.logger.log(`🖼️ gallery-dl: ${url}`);

    const baseDir = path.resolve(this.downloadsDir);
    await fs.promises.mkdir(baseDir, { recursive: true });
    const dir = await fs.promises.mkdtemp(path.join(baseDir, TMP_DIR_PREFIX));

    const args = ['-D', dir, '-o', 'cookies-update=false'];

    if (this.cookiesArg) {
      args.push('--cookies', this.cookiesArg);
    }

    args.push(url);

    try {
      // execFile, а не exec: URL приходит от пользователя, shell не участвует
      await execFileAsync(this.binaryPath, args, {
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        timeout: this.timeoutMs,
      });

      const names = await fs.promises.readdir(dir);
      const files = names
        .filter((name) =>
          IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase()),
        )
        .sort()
        .map((name) => path.join(dir, name));

      return { dir, files };
    } catch (error: any) {
      await this.removeDir(dir);

      const details: string = (error.stderr || error.message || '').trim();
      throw new Error(
        `gallery-dl: ${details.substring(0, STDERR_ERROR_MAX_LENGTH) || 'нет вывода'}`,
      );
    }
  }

  /** Удалить папку запроса вместе с содержимым; не бросает */
  async removeDir(dir: string): Promise<void> {
    await fs.promises
      .rm(dir, { recursive: true, force: true })
      .catch((error: any) =>
        this.logger.warn(`⚠️ Не удалось удалить ${dir}: ${error.message}`),
      );
  }
}
