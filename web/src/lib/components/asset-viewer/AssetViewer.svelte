<script lang="ts">
  import { focusTrap } from '#lib/actions/focus-trap.ts';
  import OnEvents from '#lib/components/OnEvents.svelte';
  import AssetViewerNavBar from '#lib/components/asset-viewer/AssetViewerNavBar.svelte';
  import { preloadManager } from '#lib/components/asset-viewer/PreloadManager.svelte.ts';
  import NextAssetAction from '#lib/components/asset-viewer/actions/NextAssetAction.svelte';
  import PreviousAssetAction from '#lib/components/asset-viewer/actions/PreviousAssetAction.svelte';
  import { ProjectionType } from '#lib/constants.ts';
  import FaceOverlayButton from '#lib/features/face-overlay/face-overlay-button.svelte';
  import { faceOverlayStore } from '#lib/features/face-overlay/face-overlay.store.svelte.ts';
  import { assetViewerManager } from '#lib/managers/asset-viewer-manager.svelte.ts';
  import { authManager } from '#lib/managers/auth-manager.svelte.ts';
  import { EditToolType, editManager } from '#lib/managers/edit/edit-manager.svelte.ts';
  import type { TimelineAsset } from '#lib/managers/timeline-manager/types.ts';
  import {
    createActivityMutation,
    deleteActivityMutation,
    getActivityStatisticsQuery,
    getMyLikeQuery,
  } from '#lib/queries/activity.query.ts';
  import { getAssetInfoQuery, getAssetOcrQuery } from '#lib/queries/asset.query.ts';
  import { createQuery, executeMutation, queryClient } from '#lib/queries/client.ts';
  import { getFacesQuery } from '#lib/queries/face.query.ts';
  import { QueryKeys } from '#lib/queries/query-keys.ts';
  import { getStackQuery } from '#lib/queries/stack.query.ts';
  import { canOpenEditorForAsset, getAssetActions } from '#lib/services/asset.service.ts';
  import { faceManager } from '#lib/stores/face.svelte.ts';
  import { ocrManager } from '#lib/stores/ocr.svelte.ts';
  import { alwaysLoadOriginalVideo } from '#lib/stores/preferences.store.ts';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '#lib/stores/slideshow.store.ts';
  import { videoAudioEventsManager } from '#lib/stores/video-audio-events.svelte.ts';
  import { videoCaptionManager } from '#lib/stores/video-caption.svelte.ts';
  import { videoFacesManager } from '#lib/stores/video-faces.svelte.ts';
  import { videoTranscriptManager } from '#lib/stores/video-transcript.svelte.ts';
  import { getSharedLink, handlePromiseError } from '#lib/utils.ts';
  import { navigateToAsset } from '#lib/utils/asset-utils.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import { InvocationTracker } from '#lib/utils/invocationTracker.ts';
  import { navigate } from '#lib/utils/navigation.ts';
  import { SlideshowHistory } from '#lib/utils/slideshow-history.ts';
  import { toTimelineAsset } from '#lib/utils/timeline-util.ts';
  import {
    AssetTypeEnum,
    ReactionType,
    type AlbumResponseDto,
    type AssetResponseDto,
    type PersonResponseDto,
    type StackResponseDto,
  } from '@immich/sdk';
  import { CommandPaletteDefaultProvider, shortcuts, shouldIgnoreEvent } from '@immich/ui';
  import { type MutationMeta } from '@tanstack/svelte-query';
  import { onDestroy, onMount, untrack } from 'svelte';
  import type { SwipeCustomEvent } from 'svelte-gestures';
  import { t } from 'svelte-i18n';
  import { fly } from 'svelte/transition';
  import { browser } from '$app/env';
  import Thumbnail from '../assets/thumbnail/Thumbnail.svelte';
  import ActivityStatus from './ActivityStatus.svelte';
  import ActivityViewer from './ActivityViewer.svelte';
  import AiInterpretationOverlay from './AiInterpretationOverlay.svelte';
  import DetailPanel from './DetailPanel.svelte';
  import ImagePanoramaViewer from './ImagePanoramaViewer.svelte';
  import OcrButton from './OcrButton.svelte';
  import RotationSuggestionChip from './RotationSuggestionChip.svelte';
  import PhotoViewer from './PhotoViewer.svelte';
  import SlideshowBar from './SlideshowBar.svelte';
  import SlideshowMetadataOverlay from './SlideshowMetadataOverlay.svelte';
  import VideoAudioEventsButton from './VideoAudioEventsButton.svelte';
  import VideoCaptionButton from './VideoCaptionButton.svelte';
  import VideoTranscriptButton from './VideoTranscriptButton.svelte';
  import VideoWrapperViewer from './VideoWrapperViewer.svelte';
  import EditorPanel from './editor/EditorPanel.svelte';
  import CropArea from './editor/transform-tool/CropArea.svelte';

  export type AssetCursor = {
    current: AssetResponseDto;
    nextAsset?: AssetResponseDto;
    previousAsset?: AssetResponseDto;
  };

  interface Props {
    cursor: AssetCursor;
    showNavigation?: boolean;
    withStacked?: boolean;
    isShared?: boolean;
    album?: AlbumResponseDto;
    person?: PersonResponseDto;
    onAssetChange?: (asset: AssetResponseDto) => void;
    onClose?: (assetId: string) => void;
    onRandom?: () => Promise<{ id: string } | undefined>;
  }

  let {
    cursor,
    showNavigation = true,
    withStacked = false,
    isShared = false,
    album,
    person,
    onAssetChange,
    onClose,
    onRandom,
  }: Props = $props();

  const {
    restartProgress: restartSlideshowProgress,
    stopProgress: stopSlideshowProgress,
    slideshowNavigation,
    slideshowState,
    slideshowRepeat,
    slideshowAutoplay,
  } = slideshowStore;
  const stackThumbnailSize = 60;
  const stackSelectedThumbnailSize = 65;

  let previewStackedAsset: AssetResponseDto | undefined = $state();

  const asset = $derived(previewStackedAsset ?? cursor.current);
  let deletedStackId = $state<string>();
  const currentStackId = $derived(withStacked && !authManager.isSharedLink ? cursor.current.stack?.id : undefined);
  const stackId = $derived(currentStackId === deletedStackId ? undefined : currentStackId);
  const activityParams = $derived({ albumId: album?.id ?? '', assetId: asset.id });
  const isActivityEnabled = $derived(!!album && isShared && authManager.authenticated);
  let sharedLink = getSharedLink();
  const queries = {
    stack: createQuery(() => ({ ...getStackQuery(stackId ?? ''), enabled: !!stackId })),
    activityStatistics: createQuery(() => ({
      ...getActivityStatisticsQuery(activityParams),
      enabled: isActivityEnabled,
    })),
    myLike: createQuery(() => ({ ...getMyLikeQuery(activityParams), enabled: isActivityEnabled })),
    ocr: createQuery(() => ({ ...getAssetOcrQuery(asset.id), enabled: !sharedLink })),
    faces: createQuery(() => ({ ...getFacesQuery(asset.id), enabled: !sharedLink })),
  };
  const stack = $derived(
    queries.stack.data?.assets.some(({ id }) => id === cursor.current.id) ? queries.stack.data : undefined,
  );
  const commentCount = $derived(queries.activityStatistics.data?.comments ?? 0);
  const likeCount = $derived(queries.activityStatistics.data?.likes ?? 0);
  const myLike = $derived(queries.myLike.data ?? null);
  const ocrData = $derived(queries.ocr.data ?? []);
  const assetFaces = $derived(queries.faces.data ?? []);
  const nextAsset = $derived(cursor.nextAsset);
  const previousAsset = $derived(cursor.previousAsset);
  const isOwner = $derived(authManager.user?.id === asset.ownerId);
  let fullscreenElement = $state<Element>();

  let isPlayingOriginalVideo = $state($alwaysLoadOriginalVideo);
  let slideshowStartAssetId = $state<string>();

  const setPlayOriginalVideo = (value: boolean) => {
    isPlayingOriginalVideo = value;
  };

  const handleFavorite = async () => {
    if (!album || !album.isActivityEnabled) {
      return;
    }

    const meta: MutationMeta = { error: { toast: 'errors.unable_to_change_favorite' } };
    await (myLike
      ? executeMutation(() => deleteActivityMutation(meta), [{ id: myLike.id }])
      : executeMutation(
          () => createActivityMutation(meta),
          [{ activityCreateDto: { ...activityParams, type: ReactionType.Like } }],
        ));
  };

  const onAssetUpdate = (updatedAsset: AssetResponseDto) => {
    if (asset.id !== updatedAsset.id) {
      return;
    }

    cursor = { ...cursor, current: updatedAsset };
    if (assetViewerManager.asset?.id === updatedAsset.id) {
      assetViewerManager.setAsset(updatedAsset);
    }
  };

  const onAssetsRestore = (assetIds: string[]) => {
    if (assetIds.includes(asset.id)) {
      onAssetUpdate({ ...asset, isTrashed: false });
    }
  };

  const onAssetsUndoArchive = async (assets: TimelineAsset[]) => {
    if (assets.length === 0) {
      return;
    }
    const restoredAsset = assets[0];
    await assetViewerManager.setAssetId(restoredAsset.id);
    await navigate({ targetRoute: 'current', assetId: restoredAsset.id });
  };

  const onStackDelete = ({ id }: { id: string }) => {
    deletedStackId = id;
    closeViewer();
  };

  const onStackUpdate = ({ id, assets }: StackResponseDto) => {
    if (stackId === id && assets.every((stackedAsset) => stackedAsset.id !== cursor.current.id)) {
      showStackedAsset(assets[0]);
    }
  };

  const showStackedAsset = (stackedAsset: AssetResponseDto) => {
    cursor = { ...cursor, current: { ...stackedAsset, stack: cursor.current.stack } };
  };

  const onPersonThumbnailReady = async ({ id: personId }: { id: string }) => {
    if (person && person.id !== personId) {
      return;
    }
    faceManager.clear();
    await faceManager.getAssetFaces(asset.id);
    await queryClient.invalidateQueries({ queryKey: QueryKeys.faces({ id: asset.id }) });
  };

  onMount(() => {
    syncAssetViewerOpenClass(true);
    const slideshowStateUnsubscribe = slideshowState.subscribe((value) => {
      if (value === SlideshowState.PlaySlideshow) {
        slideshowHistory.reset();
        slideshowHistory.queue(toTimelineAsset(asset));
        handlePromiseError(handlePlaySlideshow());
      } else if (value === SlideshowState.StopSlideshow) {
        handlePromiseError(handleStopSlideshow());
      }
    });

    const slideshowNavigationUnsubscribe = slideshowNavigation.subscribe((value) => {
      if (value !== SlideshowNavigation.Shuffle) {
        return;
      }

      slideshowHistory.reset();
      slideshowHistory.queue(toTimelineAsset(asset));
    });

    return () => {
      slideshowStateUnsubscribe();
      slideshowNavigationUnsubscribe();
    };
  });

  onDestroy(() => {
    assetViewerManager.resetPanelState();
    syncAssetViewerOpenClass(false);
    preloadManager.destroy();
  });

  const closeViewer = () => {
    onClose?.(asset.id);
  };

  const closeEditor = async () => {
    if (editManager.hasAppliedEdits) {
      const refreshedAsset = await queryClient.query(getAssetInfoQuery({ id: asset.id }));
      onAssetChange?.(refreshedAsset);
      assetViewerManager.setAsset(refreshedAsset);
    }
    assetViewerManager.closeEditor();
  };

  const tracker = new InvocationTracker();
  const navigateAsset = (order?: 'previous' | 'next') => {
    if (!order) {
      if ($slideshowState === SlideshowState.PlaySlideshow) {
        order = $slideshowNavigation === SlideshowNavigation.AscendingOrder ? 'previous' : 'next';
      } else {
        return;
      }
    }

    preloadManager.cancelBeforeNavigation(order);

    if (tracker.isActive()) {
      return;
    }

    void tracker.invoke(async () => {
      const isShuffle =
        $slideshowState === SlideshowState.PlaySlideshow && $slideshowNavigation === SlideshowNavigation.Shuffle;

      let hasNext: boolean;

      if (isShuffle) {
        hasNext = order === 'previous' ? slideshowHistory.previous() : slideshowHistory.next();
        if (!hasNext) {
          const asset = await onRandom?.();
          if (asset) {
            slideshowHistory.queue(asset);
            hasNext = true;
          }
        }
      } else {
        hasNext =
          order === 'previous' ? await navigateToAsset(cursor.previousAsset) : await navigateToAsset(cursor.nextAsset);
      }

      if ($slideshowState !== SlideshowState.PlaySlideshow) {
        return;
      }

      if (hasNext) {
        $restartSlideshowProgress = true;
        return;
      }

      if ($slideshowRepeat && slideshowStartAssetId) {
        await assetViewerManager.setAssetId(slideshowStartAssetId);
        $restartSlideshowProgress = true;
        return;
      }

      await handleStopSlideshow();
    }, $t('error_while_navigating'));
  };

  const navigateStack = (direction: 'previous' | 'next') => {
    if (!stack || !withStacked || assetViewerManager.isShowEditor) {
      return;
    }
    const currentIndex = stack.assets.findIndex(({ id }) => id === asset.id);
    if (currentIndex === -1) {
      return;
    }
    const nextIndex = direction === 'previous' ? currentIndex - 1 : currentIndex + 1;
    if (nextIndex < 0 || nextIndex >= stack.assets.length) {
      return;
    }
    showStackedAsset(stack.assets[nextIndex]);
  };

  /** Slide show mode */

  let assetViewerHtmlElement = $state<HTMLElement>();

  const slideshowHistory = new SlideshowHistory((asset) => {
    handlePromiseError(assetViewerManager.setAssetId(asset.id).then(() => ($restartSlideshowProgress = true)));
  });

  const handleVideoStarted = () => {
    if ($slideshowState === SlideshowState.PlaySlideshow) {
      $stopSlideshowProgress = true;
    }
  };

  const handlePlaySlideshow = async () => {
    slideshowStartAssetId = asset.id;
    if (!$slideshowAutoplay) {
      $slideshowState = SlideshowState.PauseSlideshow;
    }
    try {
      await assetViewerHtmlElement?.requestFullscreen?.();
    } catch (error) {
      handleError(error, $t('errors.unable_to_enter_fullscreen'));
      $slideshowState = SlideshowState.StopSlideshow;
    }
  };

  const handleStopSlideshow = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch (error) {
      handleError(error, $t('errors.unable_to_exit_fullscreen'));
    } finally {
      $stopSlideshowProgress = true;
      $slideshowState = SlideshowState.None;
    }
  };

  const handleStackedAssetMouseEvent = (isMouseOver: boolean, stackedAsset: AssetResponseDto) => {
    previewStackedAsset = isMouseOver ? stackedAsset : undefined;
  };

  let isFullScreen = $derived(!!fullscreenElement);

  $effect(() => {
    if (album && !album.isActivityEnabled && commentCount === 0) {
      assetViewerManager.closeActivityPanel();
    }
  });

  const syncAssetViewerOpenClass = (isOpen: boolean) => {
    if (browser) {
      document.body.classList.toggle('asset-viewer-open', isOpen);
    }
  };

  const refresh = async ({ id }: AssetResponseDto) => {
    ocrManager.clear();
    faceOverlayStore.clear();
    faceManager.clear();
    videoCaptionManager.clear();
    videoFacesManager.clear();
    videoTranscriptManager.clear();
    videoAudioEventsManager.clear();
    assetViewerManager.clearVideoCurrentTimeMs();
    if (!sharedLink) {
      await ocrManager.getAssetOcr(id);
      await faceManager.getAssetFaces(id);
    }
    if (asset.type === AssetTypeEnum.Video) {
      if (!sharedLink || sharedLink.showMetadata) {
        await videoTranscriptManager.getAssetTranscripts(asset.id);
      }
      if (!sharedLink) {
        await videoCaptionManager.getAssetCaptions(asset.id);
        await videoAudioEventsManager.getAssetAudioEvents(asset.id);
        await videoFacesManager.getAssetVideoFaces(asset.id);
      }
    }
  };

  $effect(() => {
    const current = asset;
    untrack(() => handlePromiseError(refresh(current)));
  });

  let lastCursor = $state<AssetCursor>();

  $effect(() => {
    if (cursor.current.id === lastCursor?.current.id) {
      return;
    }
    if (lastCursor) {
      preloadManager.updateAfterNavigation(lastCursor, cursor, sharedLink);
    }
    if (!lastCursor) {
      preloadManager.initializePreloads(cursor, sharedLink);
    }
    lastCursor = cursor;
  });

  const viewerKind = $derived.by(() => {
    if (previewStackedAsset) {
      return previewStackedAsset.type === AssetTypeEnum.Image ? 'PhotoViewer' : 'StackVideoViewer';
    }
    if (asset.type === AssetTypeEnum.Video) {
      return 'VideoViewer';
    }
    if (assetViewerManager.isPlayingMotionPhoto && asset.livePhotoVideoId) {
      return 'LiveVideoViewer';
    }

    if (
      asset.exifInfo?.projectionType === ProjectionType.EQUIRECTANGULAR ||
      (asset.originalPath && asset.originalPath.toLowerCase().endsWith('.insp'))
    ) {
      return 'ImagePanaramaViewer';
    }
    if (assetViewerManager.isShowEditor && editManager.selectedTool?.type === EditToolType.Transform) {
      return 'CropArea';
    }
    return 'PhotoViewer';
  });

  const showActivityStatus = $derived(
    $slideshowState === SlideshowState.None &&
      isShared &&
      ((album && album.isActivityEnabled) || commentCount > 0) &&
      !queries.activityStatistics.isLoading,
  );
  const showFaceButton = $derived(
    $slideshowState === SlideshowState.None &&
      asset.exifInfo?.projectionType !== ProjectionType.EQUIRECTANGULAR &&
      !assetViewerManager.isShowEditor &&
      faceManager.data.length > 0,
  );
  const showOcrButton = $derived(
    $slideshowState === SlideshowState.None && !assetViewerManager.isShowEditor && ocrManager.hasOcrData,
  );
  const showCaptionButton = $derived(
    $slideshowState === SlideshowState.None &&
      !assetViewerManager.isShowEditor &&
      asset.type === AssetTypeEnum.Video &&
      videoCaptionManager.hasCaptions,
  );
  const showTranscriptButton = $derived(
    $slideshowState === SlideshowState.None &&
      !assetViewerManager.isShowEditor &&
      asset.type === AssetTypeEnum.Video &&
      videoTranscriptManager.hasTranscript,
  );
  const showAudioEventsButton = $derived(
    $slideshowState === SlideshowState.None &&
      !assetViewerManager.isShowEditor &&
      asset.type === AssetTypeEnum.Video &&
      videoAudioEventsManager.hasEvents,
  );
  // Same tier ladder as the caption/transcript buttons above (24/80/124/180 px),
  // one 56 px step further for a fifth button.
  const audioEventsButtonMargin = $derived(
    [24, 80, 124, 180, 236][
      (showFaceButton ? 1 : 0) + (showOcrButton ? 1 : 0) + (showCaptionButton ? 1 : 0) + (showTranscriptButton ? 1 : 0)
    ],
  );

  const aiInterpretationButtonBottom = $derived(
    24 +
      (showFaceButton ? 56 : 0) +
      (showOcrButton ? 56 : 0) +
      (showCaptionButton ? 56 : 0) +
      (showTranscriptButton ? 56 : 0) +
      (showAudioEventsButton ? 56 : 0),
  );
  const { Tag, TagPeople } = $derived(getAssetActions($t, asset));

  const canInstantRotate = $derived.by(
    () =>
      !editManager.isApplyingEdits &&
      viewerKind === 'PhotoViewer' &&
      !assetViewerManager.isShowEditor &&
      $slideshowState === SlideshowState.None &&
      canOpenEditorForAsset(asset, { isOwner, isSharedLink: !!sharedLink }),
  );

  const rotateAndSave = (angle: 90 | -90) => {
    if (!canInstantRotate) {
      return;
    }

    handlePromiseError(editManager.applyInstantRotate(asset, angle));
  };

  const onInstantRotateShortcut = (event: KeyboardEvent) => {
    // eslint-disable-next-line tscompat/tscompat -- KeyboardEvent.repeat is Chrome 37+; the rule's Chrome 109 claim is wrong
    if (event.defaultPrevented || shouldIgnoreEvent(event) || event.repeat) {
      return;
    }

    // Use keyboard "code" so physical Shift+[ / Shift+] works regardless of produced character.
    const noExtraModifiers = !event.ctrlKey && !event.altKey && !event.metaKey;
    const isRotateLeft = noExtraModifiers && event.shiftKey && event.code === 'BracketLeft';
    const isRotateRight = noExtraModifiers && event.shiftKey && event.code === 'BracketRight';

    if (!isRotateLeft && !isRotateRight) {
      return;
    }

    if (!canInstantRotate) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    rotateAndSave(isRotateLeft ? -90 : 90);
  };
  const showDetailPanel = $derived(
    asset.hasMetadata &&
      $slideshowState === SlideshowState.None &&
      assetViewerManager.isShowDetailPanel &&
      !assetViewerManager.isShowEditor,
  );

  const onSwipe = (event: SwipeCustomEvent) => {
    if (assetViewerManager.zoom > 1) {
      return;
    }

    if (ocrManager.showOverlay) {
      return;
    }

    if (event.detail.direction === 'left') {
      navigateAsset('next');
    } else if (event.detail.direction === 'right') {
      navigateAsset('previous');
    }
  };
</script>

<CommandPaletteDefaultProvider name={$t('assets')} actions={[Tag, TagPeople]} />
<OnEvents
  {onAssetUpdate}
  {onAssetsRestore}
  {onAssetsUndoArchive}
  {onStackDelete}
  {onStackUpdate}
  {onPersonThumbnailReady}
/>

<svelte:document
  bind:fullscreenElement
  onkeydown={onInstantRotateShortcut}
  {@attach shortcuts([
    { shortcut: { key: 'ArrowUp' }, onShortcut: () => navigateStack('previous') },
    { shortcut: { key: 'ArrowDown' }, onShortcut: () => navigateStack('next') },
  ])}
></svelte:document>

<section
  id="immich-asset-viewer"
  class="fixed inset-s-0 top-0 grid size-full grid-cols-4 grid-rows-[64px_1fr] overflow-hidden bg-black"
  {@attach focusTrap()}
  bind:this={assetViewerHtmlElement}
>
  <!-- Top navigation bar -->
  {#if $slideshowState === SlideshowState.None && !assetViewerManager.isShowEditor}
    <div class="pointer-events-none col-span-4 col-start-1 row-span-1 row-start-1 transition-transform">
      <AssetViewerNavBar
        {asset}
        {album}
        {person}
        {stack}
        onClose={onClose ? () => onClose(stack?.primaryAssetId ?? asset.id) : undefined}
        {isPlayingOriginalVideo}
        {setPlayOriginalVideo}
      />
    </div>
  {/if}

  {#if $slideshowState !== SlideshowState.None}
    <div class="absolute inset-s-0 top-0 flex w-full justify-start">
      <SlideshowBar
        {isFullScreen}
        assetType={previewStackedAsset?.type ?? asset.type}
        onSetToFullScreen={() => assetViewerHtmlElement?.requestFullscreen?.()}
        onPrevious={() => navigateAsset('previous')}
        onNext={() => navigateAsset('next')}
        onClose={() => ($slideshowState = SlideshowState.StopSlideshow)}
      />
    </div>
  {/if}

  {#if $slideshowState === SlideshowState.None && showNavigation && !assetViewerManager.isShowEditor && !assetViewerManager.isFaceEditMode && previousAsset}
    <div class="col-span-1 col-start-1 row-span-full row-start-1 my-auto justify-self-start">
      <PreviousAssetAction onPreviousAsset={() => navigateAsset('previous')} />
    </div>
  {/if}

  <!-- Asset Viewer -->
  <div data-testid="viewer-content" class="relative z-[-1] col-span-4 col-start-1 row-span-full row-start-1">
    {#if viewerKind === 'StackVideoViewer'}
      <VideoWrapperViewer
        asset={previewStackedAsset!}
        cacheKey={previewStackedAsset!.thumbhash}
        projectionType={previewStackedAsset!.exifInfo?.projectionType}
        loopVideo={true}
        onPreviousAsset={() => navigateAsset('previous')}
        onNextAsset={() => navigateAsset('next')}
        onClose={closeViewer}
        onVideoEnded={() => navigateAsset()}
        onVideoStarted={handleVideoStarted}
        playOriginalVideo={isPlayingOriginalVideo}
      />
    {:else if viewerKind === 'LiveVideoViewer'}
      <VideoWrapperViewer
        {asset}
        assetId={asset.livePhotoVideoId!}
        cacheKey={asset.thumbhash}
        projectionType={asset.exifInfo?.projectionType}
        loopVideo={$slideshowState !== SlideshowState.PlaySlideshow}
        onPreviousAsset={() => navigateAsset('previous')}
        onNextAsset={() => navigateAsset('next')}
        onVideoEnded={() => (assetViewerManager.isPlayingMotionPhoto = false)}
        playOriginalVideo={isPlayingOriginalVideo}
      />
    {:else if viewerKind === 'ImagePanaramaViewer'}
      <ImagePanoramaViewer {asset} {ocrData} />
    {:else if viewerKind === 'CropArea'}
      <CropArea {asset} />
    {:else if viewerKind === 'PhotoViewer'}
      <PhotoViewer cursor={{ ...cursor, current: asset }} {sharedLink} {onSwipe} />
    {:else if viewerKind === 'VideoViewer'}
      <VideoWrapperViewer
        {asset}
        cacheKey={asset.thumbhash}
        projectionType={asset.exifInfo?.projectionType}
        loopVideo={$slideshowState !== SlideshowState.PlaySlideshow}
        extendedControls
        onPreviousAsset={() => navigateAsset('previous')}
        onNextAsset={() => navigateAsset('next')}
        onClose={closeViewer}
        onVideoEnded={() => navigateAsset()}
        onVideoStarted={handleVideoStarted}
        playOriginalVideo={isPlayingOriginalVideo}
      />
    {/if}

    {#if showActivityStatus}
      <div class="absolute inset-e-0 bottom-0 me-8 mb-20">
        <ActivityStatus
          disabled={!album?.isActivityEnabled}
          isLiked={myLike}
          numberOfComments={commentCount}
          numberOfLikes={likeCount}
          onFavorite={handleFavorite}
        />
      </div>
    {/if}

    {#if showFaceButton}
      <div class="absolute inset-e-0 bottom-0 me-6 mb-6">
        <FaceOverlayButton />
      </div>
    {/if}

    {#if showOcrButton}
      <div class="absolute inset-e-0 bottom-0 me-6" class:mb-20={showFaceButton} class:mb-6={!showFaceButton}>
        <OcrButton />
      </div>
    {/if}

    {#if showCaptionButton}
      <div
        class="absolute inset-e-0 bottom-0 me-6"
        class:mb-[124px]={showFaceButton && showOcrButton}
        class:mb-20={showFaceButton !== showOcrButton}
        class:mb-6={!showFaceButton && !showOcrButton}
      >
        <VideoCaptionButton />
      </div>
    {/if}

    {#if showTranscriptButton}
      <div
        class="absolute inset-e-0 bottom-0 me-6"
        class:mb-[180px]={showFaceButton && showOcrButton && showCaptionButton}
        class:mb-[124px]={(showFaceButton ? 1 : 0) + (showOcrButton ? 1 : 0) + (showCaptionButton ? 1 : 0) === 2}
        class:mb-20={(showFaceButton ? 1 : 0) + (showOcrButton ? 1 : 0) + (showCaptionButton ? 1 : 0) === 1}
        class:mb-6={!showFaceButton && !showOcrButton && !showCaptionButton}
      >
        <VideoTranscriptButton />
      </div>
    {/if}

    {#if showAudioEventsButton}
      <div class="absolute inset-e-0 bottom-0 me-6" style="margin-bottom: {audioEventsButtonMargin}px;">
        <VideoAudioEventsButton />
      </div>
    {/if}

    {#if $slideshowState === SlideshowState.None && !assetViewerManager.isShowEditor}
      <AiInterpretationOverlay {asset} buttonBottom={aiInterpretationButtonBottom} />
      <RotationSuggestionChip {asset} buttonBottom={aiInterpretationButtonBottom + 56} />
    {/if}

    {#if $slideshowState !== SlideshowState.None}
      <SlideshowMetadataOverlay {asset} />
    {/if}
  </div>

  {#if $slideshowState === SlideshowState.None && showNavigation && !assetViewerManager.isShowEditor && !assetViewerManager.isFaceEditMode && nextAsset}
    <div class="col-span-1 col-start-4 row-span-full row-start-1 my-auto justify-self-end">
      <NextAssetAction onNextAsset={() => navigateAsset('next')} />
    </div>
  {/if}

  {#if showDetailPanel || assetViewerManager.isShowEditor}
    <div
      transition:fly={{ duration: 150 }}
      data-testid="detail-panel"
      class={[
        'row-span-4 row-start-1 overflow-y-auto bg-light transition-all dark:border-l dark:border-s-immich-dark-gray',
        showDetailPanel ? 'w-90' : 'w-100',
      ]}
      translate="yes"
    >
      {#if showDetailPanel}
        <DetailPanel {asset} {assetFaces} currentAlbum={album} />
      {:else if assetViewerManager.isShowEditor}
        <EditorPanel {asset} onClose={closeEditor} />
      {/if}
    </div>
  {/if}

  {#if stack && withStacked && !assetViewerManager.isShowEditor && $slideshowState === SlideshowState.None}
    <div data-testid="stack-slideshow" class="absolute bottom-0 col-span-4 col-start-1 w-fit max-w-full">
      <div class="no-wrap horizontal-scrollbar relative flex flex-row overflow-x-auto overflow-y-hidden">
        {#each stack.assets as stackedAsset (stackedAsset.id)}
          <div
            class={['relative inline-block px-1 pb-2 transition-all']}
            style:bottom={stackedAsset.id === asset.id ? '0' : '-10px'}
          >
            <Thumbnail
              imageClass={stackedAsset.id === asset.id ? 'border-2 border-white' : 'brightness-70'}
              brokenAssetClass="text-xs"
              asset={toTimelineAsset(stackedAsset)}
              onClick={() => {
                showStackedAsset(stackedAsset);
                previewStackedAsset = undefined;
              }}
              onMouseEvent={({ isMouseOver }) => handleStackedAssetMouseEvent(isMouseOver, stackedAsset)}
              readonly
              thumbnailSize={stackedAsset.id === asset.id ? stackSelectedThumbnailSize : stackThumbnailSize}
              showStackedIcon={false}
              disableLinkMouseOver
            />

            {#if stackedAsset.id === asset.id}
              <div class="flex w-full place-content-center place-items-center">
                <div class="mt-0.5 flex size-2 rounded-full bg-white"></div>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  {/if}

  {#if isShared && album && assetViewerManager.isShowActivityPanel && authManager.authenticated}
    <div
      transition:fly={{ duration: 150 }}
      id="activity-panel"
      class="row-span-5 row-start-1 w-90 overflow-y-auto transition-all md:w-115 dark:border-l dark:border-s-immich-dark-gray"
      translate="yes"
    >
      <ActivityViewer
        disabled={!album.isActivityEnabled}
        assetType={asset.type}
        albumUsers={album.albumUsers}
        albumId={album.id}
        assetId={asset.id}
      />
    </div>
  {/if}
</section>

<style>
  #immich-asset-viewer {
    contain: layout;
  }

  .horizontal-scrollbar::-webkit-scrollbar {
    width: 8px;
    height: 10px;
  }

  /* Track */
  .horizontal-scrollbar::-webkit-scrollbar-track {
    background: #000000;
    border-radius: 16px;
  }

  /* Handle */
  .horizontal-scrollbar::-webkit-scrollbar-thumb {
    background: rgba(159, 159, 159, 0.408);
    border-radius: 16px;
  }

  /* Handle on hover */
  .horizontal-scrollbar::-webkit-scrollbar-thumb:hover {
    background: #adcbfa;
    border-radius: 16px;
  }
</style>
