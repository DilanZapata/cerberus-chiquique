import { Module } from '@nestjs/common';
import { KioskController } from './kiosk.controller';
import { KioskService } from './kiosk.service';
import { KioskAttemptsController } from './kiosk-attempts.controller';
import { KioskAttemptsService } from './kiosk-attempts.service';
import { NoveltiesModule } from '../novelties/novelties.module';
import { FaceRecognitionModule } from '../face-recognition/face-recognition.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [NoveltiesModule, FaceRecognitionModule, NotificationsModule],
  controllers: [KioskController, KioskAttemptsController],
  providers: [KioskService, KioskAttemptsService],
})
export class KioskModule {}
