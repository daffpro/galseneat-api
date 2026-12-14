import { Body, Controller, Get, Headers, HttpCode, Ip, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsArray, IsBoolean, IsOptional, IsString } from 'class-validator';
import { Acteur, Moi } from '../core/auth.guard';
import { Changement, SyncService } from './sync.service';

class PushDto {
  @IsArray() changements!: Changement[];
  @IsOptional() @IsString() appareil?: string;
  /** L'appli garde elle-même les lignes refusées faute d'abonnement. */
  @IsOptional() @IsBoolean() garde?: boolean;
}

@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  /** L'appareil envoie ses écritures en attente. */
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('push')
  @HttpCode(200)
  push(@Moi() a: Acteur, @Body() b: PushDto, @Headers('x-appareil') appareil: string | undefined, @Ip() ip: string) {
    return this.sync.pousser(a, a.dev ?? appareil ?? b.appareil, b.changements, ip, b.garde);
  }

  /** L'appareil reçoit tout ce qui a changé depuis sa dernière révision. */
  @Get('pull')
  pull(@Moi() a: Acteur, @Query('depuis') depuis: string, @Query('limite') limite: string, @Headers('x-appareil') appareil?: string) {
    return this.sync.tirer(a, a.dev ?? appareil, Number(depuis) || 0, Number(limite) || 500);
  }
}
