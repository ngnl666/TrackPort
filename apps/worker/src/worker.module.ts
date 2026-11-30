import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';

/**
 * 「做事」的那一半：解析、比對、匯出的 BullMQ processors 會註冊在這裡（第 2 週起）。
 * MVP 以 APP_ROLE=all 和 API 跑在同一個進程；要拆開時用 APP_ROLE=worker 單獨啟動，程式不用改。
 */
@Module({})
export class WorkerModule implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkerModule.name);

  onApplicationBootstrap(): void {
    this.logger.log('worker module ready (no processors registered yet)');
  }
}
