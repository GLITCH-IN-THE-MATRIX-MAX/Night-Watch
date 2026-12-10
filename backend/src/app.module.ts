import { Module } from '@nestjs/common';

import { NightWatchModule } from './night-watch/night-watch.module.js';

@Module({
  imports: [NightWatchModule],
})
export class AppModule {}
