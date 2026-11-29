// ytdlp.module.ts (НОВЫЙ ФАЙЛ)
import { Module } from '@nestjs/common';
import { YtdlpService } from './ytdlp.service';
import { GalleryDlService } from './gallery-dl.service';
import { ConfigModule } from '@nestjs/config';

@Module({
  imports: [ConfigModule],
  providers: [YtdlpService, GalleryDlService],
  exports: [YtdlpService, GalleryDlService],
})
export class YtdlpModule {}
