import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { parseCookie } from 'cookie';
import type { Request } from 'express';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { ReviewGeoGuessDto } from 'src/dtos/ai-geolocation.dto.js';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import {
  AssetBulkDeleteDto,
  AssetBulkUpdateDto,
  AssetCopyDto,
  AssetJobsDto,
  AssetMetadataBulkDeleteDto,
  AssetMetadataBulkResponseDto,
  AssetMetadataBulkUpsertDto,
  AssetMetadataResponseDto,
  AssetMetadataRouteParams,
  AssetMetadataUpsertDto,
  AssetStatsDto,
  AssetStatsResponseDto,
  UpdateAssetDto,
} from 'src/dtos/asset.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AvMetadataResponseDto } from 'src/dtos/av-metadata.dto.js';
import { AssetEditsCreateDto, AssetEditsResponseDto } from 'src/dtos/editing.dto.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import {
  RotationSuggestionApplyDto,
  RotationSuggestionDismissDto,
  RotationSuggestionListResponseDto,
  RotationSuggestionResponseDto,
} from 'src/dtos/rotation-suggestion.dto.js';
import { VideoTranscriptResponseDto } from 'src/dtos/video-transcript.dto.js';
import { ApiTag, ImmichCookie, Permission, RouteKey } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AiGeolocationService } from 'src/services/ai-geolocation.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { OrientationSuggestionService } from 'src/services/orientation-suggestion.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class AssetController {
  constructor(
    private service: AssetService,
    private orientationSuggestionService: OrientationSuggestionService,
    private aiGeolocationService: AiGeolocationService,
  ) {}

  // Declared before any ':id' route so the static path is not shadowed.
  @Get('rotation-suggestions')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List pending rotation suggestions',
    description:
      "List the authenticated user's image assets with a pending AI rotation suggestion (not applied or dismissed).",
    history: new HistoryBuilder().added('v3.5.0'),
  })
  listRotationSuggestions(@Auth() auth: AuthDto): Promise<RotationSuggestionListResponseDto> {
    return this.orientationSuggestionService.listPending(auth);
  }

  @Get(':id/rotation-suggestion')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get rotation suggestion',
    description:
      'Retrieve the latest AI rotation suggestion for an asset (suggested clockwise rotation or abstention, with model provenance). Responds with 404 when no suggestion exists or the caller cannot read the asset.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getRotationSuggestion(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<RotationSuggestionResponseDto> {
    return this.orientationSuggestionService.getOrThrow(auth, id);
  }

  @Post(':id/rotation-suggestion/apply')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Apply rotation suggestion',
    description:
      'Apply the suggested rotation through the non-destructive edit API: the suggested angle is merged into the existing rotate edit (sum mod 360, crop-first preserved) and edited thumbnails are regenerated. Never modifies the original file.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  applyRotationSuggestion(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto?: RotationSuggestionApplyDto,
  ): Promise<RotationSuggestionResponseDto> {
    return this.orientationSuggestionService.apply(auth, id, dto);
  }

  @Post(':id/rotation-suggestion/dismiss')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Dismiss rotation suggestion',
    description: 'Dismiss the suggested rotation so it no longer appears as pending.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  dismissRotationSuggestion(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto?: RotationSuggestionDismissDto,
  ): Promise<RotationSuggestionResponseDto> {
    return this.orientationSuggestionService.dismiss(auth, id, dto);
  }

  @Post(':id/ai-geolocation/review')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Review a Geo-guess candidate',
    description: 'Accept or reject one saved location candidate as the asset owner.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  reviewGeoGuess(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ReviewGeoGuessDto,
  ): Promise<AssetResponseDto> {
    return this.aiGeolocationService.review(auth, id, dto);
  }

  @Post(':id/ai-geolocation/remove')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Remove AI-inferred location',
    description:
      'Clear the location that was inferred for the asset from its AI interpretation and keep the asset from being geolocated again.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  removeAiGeolocation(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetResponseDto> {
    return this.aiGeolocationService.remove(auth, id);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.AssetStatistics })
  @Endpoint({
    summary: 'Get asset statistics',
    description: 'Retrieve various statistics about the assets owned by the authenticated user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetStatistics(@Auth() auth: AuthDto, @Query() dto: AssetStatsDto): Promise<AssetStatsResponseDto> {
    return this.service.getStatistics(auth, dto);
  }

  @Post('jobs')
  @Authenticated({ permission: Permission.JobCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Run an asset job',
    description: 'Run a specific job on a set of assets.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  runAssetJobs(@Auth() auth: AuthDto, @Body() dto: AssetJobsDto): Promise<void> {
    return this.service.run(auth, dto);
  }

  @Patch()
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Update assets',
    description: 'Updates multiple assets at the same time.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2').patchMigration('v3.0.0').patchDefault('v4.0.0'),
  })
  updateAssets(@Auth() auth: AuthDto, @Body() dto: AssetBulkUpdateDto): Promise<void> {
    return this.service.updateAll(auth, dto);
  }

  // TODO(v5): remove in favor of PATCH
  @Put()
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  updateAssetsPut(@Auth() auth: AuthDto, @Body() dto: AssetBulkUpdateDto): Promise<void> {
    return this.service.updateAll(auth, dto);
  }

  @Delete()
  @Authenticated({ permission: Permission.AssetDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete assets',
    description: 'Deletes multiple assets at the same time.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteAssets(@Auth() auth: AuthDto, @Body() dto: AssetBulkDeleteDto): Promise<void> {
    return this.service.deleteAll(auth, dto);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve an asset',
    description: 'Retrieve detailed information about a specific asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetInfo(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetResponseDto> {
    return this.service.get(auth, id) as Promise<AssetResponseDto>;
  }

  @Get(':id/av-metadata')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve audio/video stream metadata',
    description: 'Retrieve the probed stream metadata (codec, bitrate, etc.) of a specific asset.',
    history: new HistoryBuilder().added('v3.4.0'),
  })
  getAssetAvMetadata(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AvMetadataResponseDto> {
    return this.service.getAvMetadata(auth, id);
  }

  @Get(':id/transcript')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve video speech transcript',
    description: 'Retrieve sanitized speech transcript segments for the specified video asset.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getAssetTranscript(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Req() req: Request,
  ): Promise<VideoTranscriptResponseDto> {
    const rawTokens =
      (req.cookies?.[ImmichCookie.SharedLinkToken] as string | undefined) ??
      parseCookie(req.headers.cookie || '')[ImmichCookie.SharedLinkToken];
    const authTokens = rawTokens ? rawTokens.split(',') : [];
    return this.service.getTranscript(auth, id, authTokens);
  }

  @Put('copy')
  @Authenticated({ permission: Permission.AssetCopy })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Copy asset',
    description: 'Copy asset information like albums, tags, etc. from one asset to another.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  copyAsset(@Auth() auth: AuthDto, @Body() dto: AssetCopyDto): Promise<void> {
    return this.service.copy(auth, dto);
  }

  @Put('metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Upsert asset metadata',
    description: 'Upsert metadata key-value pairs for multiple assets.',
    history: new HistoryBuilder().added('v1').beta('v2.5.0'),
  })
  updateBulkAssetMetadata(
    @Auth() auth: AuthDto,
    @Body() dto: AssetMetadataBulkUpsertDto,
  ): Promise<AssetMetadataBulkResponseDto[]> {
    return this.service.upsertBulkMetadata(auth, dto);
  }

  @Delete('metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete asset metadata',
    description: 'Delete metadata key-value pairs for multiple assets.',
    history: new HistoryBuilder().added('v1').beta('v2.5.0'),
  })
  deleteBulkAssetMetadata(@Auth() auth: AuthDto, @Body() dto: AssetMetadataBulkDeleteDto): Promise<void> {
    return this.service.deleteBulkMetadata(auth, dto);
  }

  @Patch(':id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update an asset',
    description: 'Update information of a specific asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2').patchMigration('v3.0.0').patchDefault('v4.0.0'),
  })
  updateAsset(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: UpdateAssetDto,
  ): Promise<AssetResponseDto> {
    return this.service.update(auth, id, dto);
  }

  // TODO(v5): remove in favor of PATCH
  @Put(':id')
  @ApiExcludeEndpoint()
  @Authenticated({ permission: Permission.AssetUpdate })
  updateAssetPut(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: UpdateAssetDto,
  ): Promise<AssetResponseDto> {
    return this.service.update(auth, id, dto);
  }

  @Get(':id/metadata')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get asset metadata',
    description: 'Retrieve all metadata key-value pairs associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetMetadata(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetMetadataResponseDto[]> {
    return this.service.getMetadata(auth, id);
  }

  @Get(':id/ocr')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve asset OCR data',
    description: 'Retrieve all OCR (Optical Character Recognition) data associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetOcr(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetOcrResponseDto[]> {
    return this.service.getOcr(auth, id);
  }

  @Put(':id/metadata')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update asset metadata',
    description: 'Update or add metadata key-value pairs for the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateAssetMetadata(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetMetadataUpsertDto,
  ): Promise<AssetMetadataResponseDto[]> {
    return this.service.upsertMetadata(auth, id, dto);
  }

  @Get(':id/metadata/:key')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Retrieve asset metadata by key',
    description: 'Retrieve the value of a specific metadata key associated with the specified asset. Returns an empty value if the asset has no metadata under this key.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getAssetMetadataByKey(
    @Auth() auth: AuthDto,
    @Param() { id, key }: AssetMetadataRouteParams,
  ): Promise<AssetMetadataResponseDto> {
    return this.service.getMetadataByKey(auth, id, key);
  }

  @Delete(':id/metadata/:key')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete asset metadata by key',
    description: 'Delete a specific metadata key-value pair associated with the specified asset.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteAssetMetadata(@Auth() auth: AuthDto, @Param() { id, key }: AssetMetadataRouteParams): Promise<void> {
    return this.service.deleteMetadataByKey(auth, id, key);
  }

  @Get(':id/edits')
  @Authenticated({ permission: Permission.AssetEditGet })
  @Endpoint({
    summary: 'Retrieve edits for an existing asset',
    description: 'Retrieve a series of edit actions (crop, rotate, mirror) associated with the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  getAssetEdits(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetEditsResponseDto> {
    return this.service.getAssetEdits(auth, id);
  }

  @Put(':id/edits')
  @Authenticated({ permission: Permission.AssetEditCreate })
  @Endpoint({
    summary: 'Apply edits to an existing asset',
    description: 'Apply a series of edit actions (crop, rotate, mirror) to the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  editAsset(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetEditsCreateDto,
  ): Promise<AssetEditsResponseDto> {
    return this.service.editAsset(auth, id, dto);
  }

  @Delete(':id/edits')
  @Authenticated({ permission: Permission.AssetEditDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove edits from an existing asset',
    description: 'Removes all edit actions (crop, rotate, mirror) associated with the specified asset.',
    history: new HistoryBuilder().added('v2.5.0').beta('v2.5.0'),
  })
  removeAssetEdits(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.removeAssetEdits(auth, id);
  }
}
