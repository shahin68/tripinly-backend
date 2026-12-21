import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  AllowDuringOnboarding,
  type AuthUser,
  CurrentUser,
} from '../../common/auth/auth.decorators';
import { IdParamDto } from '../../common/dto/id-param.dto';
import { UPLOAD_RATE_LIMIT } from '../../common/throttling/throttling.module';
import { PageQueryDto } from '../../common/pagination/pagination';
import { UsernameParamDto } from '../users/users.dto';
import {
  PhotoDto,
  PlaceAlbumQueryDto,
  ProfilePhotoPageDto,
  RemoveTripPhotoParamDto,
  StopPhotosDto,
  UploadUrlRequestDto,
  UploadUrlResponseDto,
} from './photos.dto';
import { PhotosService } from './photos.service';

@ApiTags('photos')
@ApiBearerAuth()
@Controller()
export class PhotosController {
  constructor(private readonly photos: PhotosService) {}

  @Post('markers/:id/photos/upload-url')
  @Throttle({ default: UPLOAD_RATE_LIMIT })
  @ApiOperation({
    summary: 'Start a photo upload',
    description:
      'Creates the photo (pending_upload) and returns a pre-signed PUT URL valid 10 minutes. PUT the file with the given headers, then call POST /photos/{id}/complete. JPEG, PNG or WebP (convert HEIC to JPEG first), at most 15 MB, APP_PHOTOS_PER_STOP photos per stop (APP_PRO_PHOTOS_PER_STOP for Pro); over it 422 PHOTO_LIMIT_REACHED (details.max, details.upgrade for a free person). 503 while storage is not configured.',
  })
  @ApiCreatedResponse({ type: UploadUrlResponseDto })
  uploadUrl(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    return this.photos.requestUpload(user.id, id, body);
  }

  @Post('places/:id/photos/upload-url')
  @Throttle({ default: UPLOAD_RATE_LIMIT })
  @ApiOperation({
    summary: 'Start a place photo upload',
    description:
      'A photo on a place (an OSM place or a user place you can see), not on a trip; it stays until you delete it. Same upload flow and file rules as marker photos. At most APP_PLACE_PHOTO_DAILY_LIMIT (default 20) place photos per person in 24 hours → 422 DAILY_PHOTO_LIMIT_REACHED (details.max). 404 for a place you cannot see. photo.ready and photo.failed arrive in your own user room.',
  })
  @ApiCreatedResponse({ type: UploadUrlResponseDto })
  placeUploadUrl(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Body() body: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    return this.photos.requestPlaceUpload(user.id, id, body);
  }

  @Post('me/avatar/upload-url')
  @AllowDuringOnboarding()
  @Throttle({ default: UPLOAD_RATE_LIMIT })
  @ApiTags('me')
  @ApiOperation({
    summary: 'Start a profile photo upload',
    description:
      'Optional, also during onboarding. Same upload flow and file rules as marker photos: PUT the file, then POST /photos/{id}/complete. Once processed (photo.ready in your own user room, markerId and placeId null) it becomes your avatar on every UserSummary and on GET /me; the previous profile photo is deleted. A newer upload always wins over an older one finishing later.',
  })
  @ApiCreatedResponse({ type: UploadUrlResponseDto })
  avatarUploadUrl(
    @CurrentUser() user: AuthUser,
    @Body() body: UploadUrlRequestDto,
  ): Promise<UploadUrlResponseDto> {
    return this.photos.requestAvatarUpload(user.id, body);
  }

  @Delete('me/avatar')
  @AllowDuringOnboarding()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiTags('me')
  @ApiOperation({
    summary: 'Remove the profile photo',
    description:
      'Back to the letter avatar; the photo and its files are deleted. 204 also without a profile photo.',
  })
  @ApiNoContentResponse()
  removeAvatar(@CurrentUser() user: AuthUser): Promise<void> {
    return this.photos.removeAvatar(user.id);
  }

  @Get('places/:id/photos')
  @ApiOperation({
    summary: "A place's public album",
    description:
      'Ready photos added to the place (never trip photos), most liked, then first uploaded; then its Commons images. No total cap: pages by offset (photos already loaded) and limit (1-100, default 100); a page shorter than limit is the last. Empty for a trip spot (not on the map) and a hidden spot. Your own place photos still processing or failed are included. A photo by someone you blocked (or who blocked you) shows without its uploader.',
  })
  @ApiOkResponse({ type: [PhotoDto] })
  placeGallery(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
    @Query() page: PlaceAlbumQueryDto,
  ): Promise<PhotoDto[]> {
    return this.photos.placeGallery(user.id, id, page);
  }

  @Post('photos/:id/complete')
  @AllowDuringOnboarding()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Confirm an upload',
    description:
      'The uploader confirms the file is uploaded; processing starts (photo.ready follows). Calling it again returns the photo as it is. Allowed during onboarding (for a profile photo).',
  })
  @ApiAcceptedResponse({ type: PhotoDto })
  complete(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<PhotoDto> {
    return this.photos.complete(user.id, id);
  }

  @Get('markers/:id/photos')
  @ApiOperation({
    summary:
      "A stop's Photos sheet: its trip album and its place's public album",
    description:
      "Two lists that never mix (Two worlds, 2026-12-13). `trip`: members' uploads still processing or failed first, then the trip owner's photos, then members', each most liked, then first uploaded. `public`: the place's public album, read only here (see GET /places/{id}/photos), empty for a trip spot.",
  })
  @ApiOkResponse({ type: StopPhotosDto })
  gallery(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<StopPhotosDto> {
    return this.photos.gallery(user.id, id);
  }

  @Delete('markers/:id/photos/:photoId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: "The trip owner takes someone's photo off the trip",
    description:
      "Only the trip owner, only someone else's photo (their own they delete). The photo isn't deleted: it waits in its uploader's profile Photos, shown nowhere. No notice. The stop takes its next best photo as its cover.",
  })
  @ApiNoContentResponse()
  removeFromTrip(
    @CurrentUser() user: AuthUser,
    @Param() { id, photoId }: RemoveTripPhotoParamDto,
  ): Promise<void> {
    return this.photos.removeFromTrip(user.id, id, photoId);
  }

  @Get('me/photos')
  @ApiOperation({
    summary: 'My photos (Profile, Photos)',
    description:
      'Every photo I added (not my profile photo), newest first: in trip albums, in public albums, and those shown nowhere (shownIn null) because their stop, day, trip or place went, I left the trip, the owner removed it, or its spot is off the map.',
  })
  @ApiOkResponse({ type: ProfilePhotoPageDto })
  myPhotos(
    @CurrentUser() user: AuthUser,
    @Query() query: PageQueryDto,
  ): Promise<ProfilePhotoPageDto> {
    return this.photos.myPhotos(user.id, query.cursor, query.limit);
  }

  @Get('users/:username/photos')
  @ApiOperation({
    summary: "Someone's public photos (their profile's Photos)",
    description:
      'Their photos in public albums of places on the map, newest first. Never trip photos. Unknown or suspended users, and users with a block either way: 404.',
  })
  @ApiOkResponse({ type: ProfilePhotoPageDto })
  userPhotos(
    @CurrentUser() user: AuthUser,
    @Param() { username }: UsernameParamDto,
    @Query() query: PageQueryDto,
  ): Promise<ProfilePhotoPageDto> {
    return this.photos.userPhotos(user.id, username, query.cursor, query.limit);
  }

  @Delete('photos/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a photo',
    description:
      "Only its uploader (Two worlds, 2026-12-13). A stop whose cover it was takes its next best photo. A trip owner takes someone else's photo off the trip with DELETE /markers/{id}/photos/{photoId} instead.",
  })
  @ApiNoContentResponse()
  delete(
    @CurrentUser() user: AuthUser,
    @Param() { id }: IdParamDto,
  ): Promise<void> {
    return this.photos.delete(user.id, id);
  }
}
