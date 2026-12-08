import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Injectable,
  Param,
  Post,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { unlink } from 'node:fs/promises';
import { ConversionBoundaryGuard, type ConversionRequest } from './conversion-boundary.js';
import { ConversionsService } from './conversions.service.js';
import {
  CONVERSION_DIRECTIONS,
  DEMO_MODE,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_ENTRIES,
  MAX_IMAGE_PIXELS,
  MAX_UPLOAD_BYTES,
} from './conversion-policy.js';
import type { StagedUpload } from './upload-validation.js';
import { UPLOAD_STAGING_DIRECTORY } from './upload-staging.js';
import { UploadBudgetInterceptor } from './upload-budget.interceptor.js';
import { downloadDisposition } from '../../common/download-disposition.js';
import { TRUSTED_SAMPLES } from './private-demo.js';
import { AuthError } from '../auth/auth-error.js';

@Injectable()
export class ConversionUploadGuard implements CanActivate {
  canActivate() {
    if (TRUSTED_SAMPLES)
      throw new AuthError(403, 'SAMPLE_ONLY', 'This demo accepts bundled sample IDs only.');
    return true;
  }
}

@Injectable()
export class TrustedSampleGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    if (!TRUSTED_SAMPLES)
      throw new AuthError(404, 'NOT_FOUND', 'Sample conversions are not enabled.');
    const request = context.switchToHttp().getRequest<ConversionRequest>();
    if (request.conversionPrincipal.kind === 'api')
      throw new AuthError(403, 'SAMPLE_ONLY', 'Use a first-party guest or account session.');
    if (!/^application\/json(?:\s*;|$)/i.test(request.get('Content-Type') ?? ''))
      throw new AuthError(415, 'INVALID_SAMPLE', 'Sample selection requires application/json.');
    return true;
  }
}

@Injectable()
export class ConversionAdmissionGuard implements CanActivate {
  constructor(private readonly conversions: ConversionsService) {}
  async canActivate(context: ExecutionContext) {
    await this.conversions.preflight(
      context.switchToHttp().getRequest<ConversionRequest>().conversionPrincipal,
    );
    return true;
  }
}

@Controller('conversions')
@UseGuards(ConversionBoundaryGuard)
export class ConversionsController {
  constructor(private readonly conversions: ConversionsService) {}
  @Post()
  @HttpCode(202)
  @UseGuards(ConversionUploadGuard, ConversionAdmissionGuard)
  @UseInterceptors(
    UploadBudgetInterceptor,
    FileInterceptor('file', {
      // Browsers send non-extended multipart filenames as UTF-8.
      defParamCharset: 'utf8',
      dest: UPLOAD_STAGING_DIRECTORY,
      limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1,
        fields: 1,
        fieldSize: 16,
        parts: 2,
        fieldNameSize: 32,
        fieldNestingDepth: 0,
        fieldArrayIndexLimit: 0,
      },
    }),
  )
  async create(
    @Req() request: ConversionRequest,
    @UploadedFile() file: StagedUpload | undefined,
    @Body() body: unknown,
  ) {
    try {
      return await this.conversions.create(request.conversionPrincipal, file, body);
    } finally {
      if (file) await unlink(file.path).catch(() => undefined);
    }
  }
  @Post('samples')
  @HttpCode(202)
  @UseGuards(TrustedSampleGuard, ConversionAdmissionGuard)
  @UseInterceptors(UploadBudgetInterceptor)
  createSample(@Req() request: ConversionRequest, @Body() body: unknown) {
    return this.conversions.createSample(request.conversionPrincipal, body);
  }
  @Get(':id')
  status(@Req() request: ConversionRequest, @Param('id') id: string) {
    return this.conversions.status(request.conversionPrincipal, id, request.retainedGuest);
  }
  @Get(':id/download')
  async download(
    @Req() request: ConversionRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const file = await this.conversions.download(
      request.conversionPrincipal,
      id,
      request.retainedGuest,
    );
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(file.body, {
      type: file.mime,
      length: file.size,
      disposition: downloadDisposition(file.name),
    });
  }
}

@Controller('capabilities')
export class ConversionCapabilitiesController {
  @Get()
  @Header('Cache-Control', 'no-store')
  read() {
    return {
      maxUploadBytes: MAX_UPLOAD_BYTES,
      maxImagePixels: MAX_IMAGE_PIXELS,
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
      maxArchiveEntries: MAX_ARCHIVE_ENTRIES,
      pollIntervalMs: DEMO_MODE ? 3_000 : 1_500,
      directions: DEMO_MODE ? { jpg: ['png'], png: ['jpg'] } : CONVERSION_DIRECTIONS,
    };
  }
}
