import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import type { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  PlaceProfileAssetIdsDto,
  PlaceApplyLocationResponseDto,
  PlaceDismissDto,
  PlaceProfileAssetsAddDto,
  PlaceProfileCreateDto,
  PlaceProfileResponseDto,
  PlaceProfileUpdateDto,
  PlaceSearchDto,
  PlaceSearchResponseDto, PlaceProfileAssetParamsDto, PlaceProfileIdParamDto
} from 'src/dtos/place-profile.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { PlaceProfileService } from 'src/services/place-profile.service.js';

@ApiTags(ApiTag.PlaceProfiles)
@Controller('place-profiles')
export class PlaceProfileController {
  constructor(private service: PlaceProfileService) {}

  @Post()
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Create a place profile',
    description: 'Curate photos of one physical place and derive a searchable fingerprint from them.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  createPlaceProfile(@Auth() auth: AuthDto, @Body() dto: PlaceProfileCreateDto): Promise<PlaceProfileResponseDto> {
    return this.service.create(auth, dto);
  }

  @Get()
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List place profiles',
    description: 'List the authenticated user place profiles, newest activity first.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getPlaceProfiles(@Auth() auth: AuthDto): Promise<PlaceProfileResponseDto[]> {
    return this.service.getAll(auth);
  }

  @Get(':id')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get a place profile',
    description: 'Retrieve one place profile with its descriptor status and exemplar stats.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getPlaceProfile(@Auth() auth: AuthDto, @Param() { id }: PlaceProfileIdParamDto): Promise<PlaceProfileResponseDto> {
    return this.service.get(auth, id);
  }

  @Get(':id/assets')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List exemplar photos',
    description: 'List the photos that define this place profile, in membership order.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  getPlaceProfileAssets(@Auth() auth: AuthDto, @Param() { id }: PlaceProfileIdParamDto): Promise<AssetResponseDto[]> {
    return this.service.getExemplars(auth, id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Update a place profile',
    description: 'Rename a place profile or set/clear its map pin.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  updatePlaceProfile(
    @Auth() auth: AuthDto,
    @Param() { id }: PlaceProfileIdParamDto,
    @Body() dto: PlaceProfileUpdateDto,
  ): Promise<PlaceProfileResponseDto> {
    return this.service.update(auth, id, dto);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a place profile',
    description: 'Delete a place profile. The exemplar photos themselves are not touched.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  deletePlaceProfile(@Auth() auth: AuthDto, @Param() { id }: PlaceProfileIdParamDto): Promise<void> {
    return this.service.delete(auth, id);
  }

  @Post(':id/assets')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Add exemplar photos',
    description: 'Add photos to a place profile; the fingerprint is refreshed.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  addPlaceProfileAssets(
    @Auth() auth: AuthDto,
    @Param() { id }: PlaceProfileIdParamDto,
    @Body() dto: PlaceProfileAssetsAddDto,
  ): Promise<PlaceProfileResponseDto> {
    return this.service.addExemplars(auth, id, dto);
  }

  @Delete(':id/assets/:assetId')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Remove an exemplar photo',
    description: 'Remove one photo from a place profile; the fingerprint is refreshed.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  removePlaceProfileAsset(@Auth() auth: AuthDto, @Param() { id, assetId }: PlaceProfileAssetParamsDto): Promise<PlaceProfileResponseDto> {
    return this.service.removeExemplar(auth, id, assetId);
  }

  @Post(':id/search')
  @Authenticated({ permission: Permission.AssetRead })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Search photos of this place',
    description:
      'Find other photos of the same place using the profile fingerprint: a centroid of the exemplar photo embeddings, fused with the LLM place descriptor when one is ready.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  searchPlaceProfile(
    @Auth() auth: AuthDto,
    @Param() { id }: PlaceProfileIdParamDto,
    @Body() dto: PlaceSearchDto,
  ): Promise<PlaceSearchResponseDto> {
    return this.service.search(auth, id, dto);
  }

  @Post(':id/dismiss')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Dismiss matched photos',
    description: 'Mark matched photos as "not this place"; they are excluded from every later search of this profile.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  dismissPlaceProfileAssets(@Auth() auth: AuthDto, @Param() { id }: PlaceProfileIdParamDto, @Body() dto: PlaceDismissDto): Promise<void> {
    return this.service.dismiss(auth, id, dto);
  }

  @Delete(':id/dismissals/:assetId')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Un-dismiss a photo',
    description: 'Remove a dismissal so the photo can appear in searches again.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  undismissPlaceProfileAsset(
    @Auth() auth: AuthDto,
    @Param() { id, assetId }: PlaceProfileAssetParamsDto,
  ): Promise<void> {
    return this.service.undismiss(auth, id, assetId);
  }

  @Post(':id/regenerate')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Regenerate the place descriptor',
    description: 'Queue a fresh fingerprint generation for this place profile.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  regeneratePlaceProfile(@Auth() auth: AuthDto, @Param() { id }: PlaceProfileIdParamDto): Promise<PlaceProfileResponseDto> {
    return this.service.regenerate(auth, id);
  }

  @Post(':id/apply-location')
  @Authenticated({ permission: Permission.AssetUpdate })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Apply the place pin to matched photos',
    description:
      'Write the place pin coordinates to matched photos that have no location, recorded with provenance so it can be removed later.',
    history: new HistoryBuilder().added('v3.5.0'),
  })
  applyPlaceProfileLocation(
    @Auth() auth: AuthDto,
    @Param() { id }: PlaceProfileIdParamDto,
    @Body() dto: PlaceProfileAssetIdsDto,
  ): Promise<PlaceApplyLocationResponseDto> {
    return this.service.applyLocation(auth, id, dto);
  }
}
