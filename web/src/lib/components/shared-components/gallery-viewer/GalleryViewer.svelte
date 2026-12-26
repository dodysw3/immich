<script lang="ts">
  import OnEvents from '#lib/components/OnEvents.svelte';
  import type { AssetCursor } from '#lib/components/asset-viewer/AssetViewer.svelte';
  import AssetSelectionRotateShortcuts from '#lib/components/assets/AssetSelectionRotateShortcuts.svelte';
  import Thumbnail from '#lib/components/assets/thumbnail/Thumbnail.svelte';
  import Portal from '#lib/elements/Portal.svelte';
  import type { AssetMultiSelectManager } from '#lib/managers/asset-multi-select-manager.svelte.ts';
  import { assetViewerManager } from '#lib/managers/asset-viewer-manager.svelte.ts';
  import type { TimelineAsset, Viewport } from '#lib/managers/timeline-manager/types.ts';
  import type { TranscriptionPresentation } from '#lib/managers/transcription-presentation-manager.svelte.ts';
  import AssetDeleteConfirmModal from '#lib/modals/AssetDeleteConfirmModal.svelte';
  import ShortcutsModal from '#lib/modals/ShortcutsModal.svelte';
  import { readPreloadedQuery } from '#lib/queries/client.ts';
  import { getUserConfigQuery } from '#lib/queries/config-user.query.ts';
  import { Route } from '#lib/route.ts';
  import { keyboardManager } from '#lib/stores/keyboard-manager.svelte.ts';
  import { showDeleteModal } from '#lib/stores/preferences.store.ts';
  import { handlePromiseError } from '#lib/utils.ts';
  import { deleteAssets } from '#lib/utils/actions.ts';
  import {
    archiveAssets,
    getNextAsset,
    getPreviousAsset,
    navigateToAsset,
    openAssetOrDocument,
  } from '#lib/utils/asset-utils.ts';
  import { moveFocus } from '#lib/utils/focus-util.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import { getJustifiedLayoutFromAssets } from '#lib/utils/layout-utils.ts';
  import { navigate } from '#lib/utils/navigation.ts';
  import {
    findGhostPagesNearViewport,
    getContainerHeight,
    getLoadedAssets,
    type PageMap,
  } from '#lib/utils/page-map.ts';
  import { isTimelineAsset, toTimelineAsset } from '#lib/utils/timeline-util.ts';
  import { TUNABLES } from '#lib/utils/tunables.ts';
  import { AssetVisibility, type AssetResponseDto, type TranscriptionMatchDto } from '@immich/sdk';
  import { modalManager, shortcuts, type ShortcutOptions } from '@immich/ui';
  import { debounce, throttle } from 'lodash-es';
  import { t } from 'svelte-i18n';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { goto } from '$app/navigation';

  const {
    TIMELINE: { INTERSECTION_EXPAND_TOP, INTERSECTION_EXPAND_BOTTOM },
  } = TUNABLES;

  type Props = {
    assets: AssetResponseDto[];
    viewerAssets?: AssetResponseDto[];
    assetInteraction: AssetMultiSelectManager;
    showArchiveIcon?: boolean;
    viewport: Viewport;
    onEndReached?: (() => void) | undefined;
    onAssetChange?: (asset: AssetResponseDto) => void;
    onAssetRemove?: (assetId: string) => void;
    showAssetName?: boolean;
    onReload?: (() => void) | undefined;
    pageHeaderOffset?: number;
    slidingWindowOffset?: number;
    arrowNavigation?: boolean;
    allowDeletion?: boolean;
    pageMap?: PageMap | undefined;
    reloadPage?: ((pageNum: number) => Promise<void>) | undefined;
    /** Transcription match presentation keyed by asset id (Transcription search only). */
    transcriptionMatches?: SvelteMap<string, TranscriptionPresentation> | undefined;
    onSelectTranscriptionMoment?: ((assetId: string, match: TranscriptionMatchDto) => void) | undefined;
    onLoadTranscriptionMoments?:
      ((assetId: string) => Promise<{ moments: TranscriptionMatchDto[]; nextCursor: string | null }>) | undefined;
    /** Opens the viewer at the selected match instead of an ordinary asset open. */
    onOpenTranscriptionMatch?: ((assetId: string, match: TranscriptionMatchDto) => void) | undefined;
  };

  let {
    assets = $bindable(),
    viewerAssets,
    assetInteraction,
    showArchiveIcon = false,
    viewport,
    onEndReached = undefined,
    onAssetChange,
    onAssetRemove,
    showAssetName = false,
    onReload = undefined,
    slidingWindowOffset = 0,
    pageHeaderOffset = 0,
    arrowNavigation = true,
    allowDeletion = true,
    pageMap = undefined,
    reloadPage = undefined,
    transcriptionMatches = undefined,
    onSelectTranscriptionMoment = undefined,
    onLoadTranscriptionMoments = undefined,
    onOpenTranscriptionMatch = undefined,
  }: Props = $props();

  const resolvedAssets = $derived(pageMap ? getLoadedAssets(pageMap) : assets);

  // Instant edits emit the updated asset after regenerated media is ready.
  // Refresh both the thumbnail cache key and dimensions without reloading search.
  // Archiving the asset open in the viewer removes it from the list.
  const onAssetUpdate = async (asset: AssetResponseDto) => {
    const listedAsset = assets.find(({ id }) => id === asset.id);
    const becameArchived = Boolean(asset.isArchived && listedAsset && !listedAsset.isArchived);
    const lists = [assets, viewerAssets];
    if (pageMap) {
      for (const state of Object.values(pageMap)) {
        if (state.status === 'loaded') {
          lists.push(state.assets);
        }
      }
    }
    for (const list of lists) {
      const index = list?.findIndex(({ id }) => id === asset.id) ?? -1;
      if (list && index !== -1) {
        list[index] = asset;
      }
    }
    if (assetInteraction.hasSelectedAsset(asset.id)) {
      assetInteraction.selectAsset(toTimelineAsset(asset));
    }
    if (becameArchived && assetViewerManager.asset?.id === asset.id) {
      await removeViewedAsset();
    }
  };

  const navigationAssets = $derived(viewerAssets ?? resolvedAssets);

  const geometry = $derived(
    getJustifiedLayoutFromAssets(resolvedAssets, {
      spacing: 2,
      heightTolerance: 0.5,
      rowHeight: Math.floor(viewport.width) < 850 ? 100 : 235,
      rowWidth: Math.floor(viewport.width),
    }),
  );

  const loadingHeightSum = $derived.by(() => {
    if (!pageMap) {
      return 0;
    }
    let sum = 0;
    for (const state of Object.values(pageMap)) {
      if (state.status === 'loading') {
        sum += state.ghostHeight;
      }
    }
    return sum;
  });

  $effect(() => {
    if (!pageMap) {
      return;
    }
    const sortedKeys = Object.keys(pageMap)
      .map(Number)
      .sort((a, b) => a - b);
    for (const pageNum of sortedKeys) {
      const state = pageMap[pageNum];
      if (state.status !== 'loaded') {
        continue;
      }
      const range = pageAssetRanges.get(pageNum);
      if (!range) {
        continue;
      }
      const height = geometry.getTop(range.last) + geometry.getHeight(range.last) - geometry.getTop(range.first);
      if (state.height !== height) {
        pageMap[pageNum] = { ...state, height };
      }
    }
  });

  const effectiveContainerHeight = $derived(
    pageMap ? getContainerHeight(pageMap) + loadingHeightSum : geometry.containerHeight,
  );

  const assetPositionOffsets = $derived.by(() => {
    if (!pageMap) {
      return [];
    }
    const offsets: number[] = [];
    const sortedKeys = Object.keys(pageMap)
      .map(Number)
      .sort((a, b) => a - b);
    let ghostAccum = 0;

    for (const key of sortedKeys) {
      const state = pageMap[key];
      if (state.status === 'ghost') {
        ghostAccum += state.height;
      } else if (state.status === 'loaded') {
        for (let j = 0; j < state.assets.length; j++) {
          offsets.push(ghostAccum);
        }
      }
    }

    return offsets;
  });

  const pageAssetRanges = $derived.by(() => {
    if (!pageMap) {
      return new SvelteMap<number, { first: number; last: number }>();
    }
    const ranges = new SvelteMap<number, { first: number; last: number }>();
    const sortedKeys = Object.keys(pageMap)
      .map(Number)
      .sort((a, b) => a - b);
    let assetIndex = 0;

    for (const pageNum of sortedKeys) {
      const state = pageMap[pageNum];
      if (state.status !== 'loaded') {
        continue;
      }
      const first = assetIndex;
      assetIndex += state.assets.length;
      ranges.set(pageNum, { first, last: assetIndex - 1 });
    }

    return ranges;
  });

  const visibleLoadingPages = $derived.by(() => {
    if (!pageMap) {
      return [];
    }
    const sortedKeys = Object.keys(pageMap)
      .map(Number)
      .sort((a, b) => a - b);
    const result: { top: number; height: number }[] = [];
    let accumulated = 0;
    const windowBottom = slidingWindow.bottom;
    const windowTop = slidingWindow.top - pageHeaderOffset;

    for (const key of sortedKeys) {
      const state = pageMap[key];
      if (state.status === 'loading') {
        const top = accumulated;
        const height = state.ghostHeight || 0;
        if (height > 0 && top + height > windowTop && top < windowBottom) {
          result.push({ top, height });
        }
        accumulated += height;
      } else if (state.status === 'loaded' || state.status === 'ghost') {
        accumulated += state.height;
      }
    }
    return result;
  });

  let lastViewportWidth = $state(viewport.width);
  $effect(() => {
    if (pageMap && lastViewportWidth > 0 && viewport.width !== lastViewportWidth) {
      for (const pageNum of Object.keys(pageMap)
        .map(Number)
        .sort((a, b) => a - b)) {
        const state = pageMap[pageNum];
        if (state.status === 'ghost') {
          pageMap[pageNum] = { status: 'unloaded' };
        }
      }
    }
    lastViewportWidth = viewport.width;
  });

  const getStyle = (i: number) => {
    const offset = assetPositionOffsets[i] || 0;
    return `top: ${geometry.getTop(i) + offset}px; left: ${geometry.getLeft(i)}px; width: ${geometry.getWidth(i)}px; height: ${geometry.getHeight(i)}px;`;
  };

  const isInOrNearViewport = (i: number) => {
    const window = slidingWindow;
    const offset = assetPositionOffsets[i] || 0;
    const top = geometry.getTop(i) + offset;
    return top + pageHeaderOffset < window.bottom && top + geometry.getHeight(i) > window.top;
  };

  let lastAssetMouseEvent: TimelineAsset | null = $state(null);
  let scrollTop = $state(0);

  let slidingWindow = $derived.by(() => {
    const top = (scrollTop || 0) - slidingWindowOffset - INTERSECTION_EXPAND_TOP;
    const bottom = top + viewport.height + slidingWindowOffset + INTERSECTION_EXPAND_BOTTOM;
    return { top, bottom };
  });

  const updateSlidingWindow = () => {
    scrollTop = document.scrollingElement?.scrollTop ?? 0;
    if (pageMap) {
      runEviction();
      triggerGhostReloads();
    }
  };

  const debouncedOnEndReached = debounce(
    () => {
      if (pageMap) {
        const loadingPages = Object.values(pageMap).filter((s) => s.status === 'loading');
        if (loadingPages.length === 0) {
          onEndReached?.();
        }
      } else {
        onEndReached?.();
      }
    },
    750,
    { maxWait: 100, leading: true },
  );

  const runEviction = throttle(
    () => {
      if (!pageMap || !reloadPage) {
        return;
      }
      const threshold = 3;
      const currentScroll = document.scrollingElement?.scrollTop ?? 0;
      const viewportH = viewport.height || 800;
      const rangeTop = currentScroll - threshold * viewportH;
      const rangeBottom = currentScroll + viewportH + threshold * viewportH;

      let accumulated = 0;
      const sortedKeys = Object.keys(pageMap)
        .map(Number)
        .sort((a, b) => a - b);

      for (const pageNum of sortedKeys) {
        const state = pageMap[pageNum];
        let pageHeight = 0;
        if (state.status === 'loaded') {
          const range = pageAssetRanges.get(pageNum);
          if (range) {
            pageHeight = geometry.getTop(range.last) + geometry.getHeight(range.last) - geometry.getTop(range.first);
          }
        } else if (state.status === 'ghost') {
          pageHeight = state.height;
        }

        const pageTop = accumulated;
        const pageBottom = accumulated + pageHeight;

        if (state.status === 'loaded' && pageHeight > 0 && (pageBottom <= rangeTop || pageTop >= rangeBottom)) {
          pageMap[pageNum] = { status: 'ghost', height: pageHeight };
        }

        if (pageHeight > 0) {
          accumulated += pageHeight;
        }
      }
    },
    200,
    { trailing: true },
  );

  const triggerGhostReloads = throttle(
    () => {
      if (!pageMap || !reloadPage) {
        return;
      }
      const currentScroll = document.scrollingElement?.scrollTop ?? 0;
      const viewportH = viewport.height || 800;
      const threshold = 2;

      const nearbyGhosts = findGhostPagesNearViewport(pageMap, currentScroll, viewportH, threshold);

      for (const pageNum of nearbyGhosts) {
        const currentState = pageMap[pageNum];
        if (!(currentState && currentState.status === 'ghost') || loadingPagesSet.has(pageNum)) {
          continue;
        }

        loadingPagesSet.add(pageNum);
        pageMap[pageNum] = { status: 'loading', ghostHeight: currentState.height };
        handlePromiseError(
          reloadPage(pageNum).finally(() => {
            loadingPagesSet.delete(pageNum);
          }),
        );
      }
    },
    250,
    { trailing: true },
  );

  const loadingPagesSet = new SvelteSet<number>();

  let lastEndReachedBottom = 0;
  $effect(() => {
    if (effectiveContainerHeight - slidingWindow.bottom <= viewport.height) {
      if (slidingWindow.bottom > lastEndReachedBottom || lastEndReachedBottom === 0) {
        debouncedOnEndReached();
        lastEndReachedBottom = slidingWindow.bottom;
      }
    } else {
      lastEndReachedBottom = 0;
    }
  });

  const selectAllAssets = () => {
    assetInteraction.selectAssets(resolvedAssets.map((a) => toTimelineAsset(a)));
  };

  const handleSelectAssets = (asset: TimelineAsset) => {
    if (!asset) {
      return;
    }
    const deselect = assetInteraction.hasSelectedAsset(asset.id);

    if (deselect) {
      for (const candidate of assetInteraction.candidates) {
        assetInteraction.removeAssetFromMultiselectGroup(candidate.id);
      }
      assetInteraction.removeAssetFromMultiselectGroup(asset.id);
    } else {
      for (const candidate of assetInteraction.candidates) {
        assetInteraction.selectAsset(candidate);
      }
      assetInteraction.selectAsset(asset);
    }

    assetInteraction.clearCandidates();
    assetInteraction.setAssetSelectionStart(deselect ? null : asset);
  };

  const handleSelectAssetCandidates = (asset: TimelineAsset | null) => {
    if (asset) {
      selectAssetCandidates(asset);
    }
    lastAssetMouseEvent = asset;
  };

  const selectAssetCandidates = (endAsset: TimelineAsset) => {
    if (!keyboardManager.shift) {
      return;
    }

    const startAsset = assetInteraction.startAsset;
    if (!startAsset) {
      return;
    }

    let start = resolvedAssets.findIndex((a) => a.id === startAsset.id);
    let end = resolvedAssets.findIndex((a) => a.id === endAsset.id);

    if (start > end) {
      [start, end] = [end, start];
    }

    assetInteraction.setAssetSelectionCandidates(resolvedAssets.slice(start, end + 1).map((a) => toTimelineAsset(a)));
  };

  const onSelectStart = (event: Event) => {
    if (assetInteraction.selectionActive && keyboardManager.shift) {
      event.preventDefault();
    }
  };

  const onDelete = () => {
    const hasTrashedAsset = assetInteraction.assets.some((asset) => asset.isTrashed);
    handlePromiseError(trashOrDelete(hasTrashedAsset));
  };

  const trashOrDelete = async (force: boolean = false) => {
    const forceOrNoTrash = force || !readPreloadedQuery(getUserConfigQuery()).trash.enabled;
    const selectedAssets = assetInteraction.assets;

    if ($showDeleteModal && forceOrNoTrash) {
      const confirmed = await modalManager.show(AssetDeleteConfirmModal, { size: selectedAssets.length });
      if (!confirmed) {
        return;
      }
    }

    const removeFromData = (assetIds: string[]) => {
      if (pageMap) {
        for (const state of Object.values(pageMap)) {
          if (state.status === 'loaded') {
            state.assets = state.assets.filter((a) => !assetIds.includes(a.id));
          }
        }
      } else {
        assets = assets.filter((asset) => !assetIds.includes(asset.id));
      }
    };

    await deleteAssets(forceOrNoTrash, removeFromData, selectedAssets, onReload);

    assetInteraction.clear();
  };

  const toggleArchive = async () => {
    const ids = await archiveAssets(
      assetInteraction.assets,
      assetInteraction.isAllArchived ? AssetVisibility.Timeline : AssetVisibility.Archive,
    );
    if (ids) {
      if (pageMap) {
        for (const state of Object.values(pageMap)) {
          if (state.status === 'loaded') {
            state.assets = state.assets.filter((a) => !ids.includes(a.id));
          }
        }
      } else {
        assets = assets.filter((asset) => !ids.includes(asset.id));
      }
      assetInteraction.clear();
    }
  };

  const focusNextAsset = () => moveFocus((element) => element.dataset.thumbnailFocusContainer !== undefined, 'next');
  const focusPreviousAsset = () =>
    moveFocus((element) => element.dataset.thumbnailFocusContainer !== undefined, 'previous');

  let isShortcutModalOpen = false;

  const handleOpenShortcutModal = async () => {
    if (isShortcutModalOpen) {
      return;
    }

    isShortcutModalOpen = true;
    await modalManager.show(ShortcutsModal, {});
    isShortcutModalOpen = false;
  };

  const shortcutList = $derived(
    (() => {
      if (assetViewerManager.isViewing) {
        return [];
      }

      const shortcuts: ShortcutOptions[] = [
        { shortcut: { key: '?', shift: true }, onShortcut: handleOpenShortcutModal },
        { shortcut: { key: '/' }, onShortcut: () => goto(Route.explore()) },
        { shortcut: { key: 'A', ctrl: true }, onShortcut: () => selectAllAssets() },
        ...(arrowNavigation
          ? [
              { shortcut: { key: 'ArrowRight' }, preventDefault: false, onShortcut: focusNextAsset },
              { shortcut: { key: 'ArrowLeft' }, preventDefault: false, onShortcut: focusPreviousAsset },
            ]
          : []),
      ];

      if (assetInteraction.selectionActive) {
        shortcuts.push(
          { shortcut: { key: 'Escape' }, onShortcut: () => assetInteraction.clear() },
          { shortcut: { key: 'D', ctrl: true }, onShortcut: () => assetInteraction.clear() },
        );
        if (allowDeletion) {
          shortcuts.push(
            { shortcut: { key: 'Delete' }, onShortcut: onDelete },
            { shortcut: { key: 'Delete', shift: true }, onShortcut: () => trashOrDelete(true) },
            { shortcut: { key: 'a', shift: true }, onShortcut: toggleArchive },
          );
        }
      }

      return shortcuts;
    })(),
  );

  const handleRandom = async (): Promise<{ id: string } | undefined> => {
    if (navigationAssets.length === 0) {
      return;
    }
    try {
      const randomIndex = Math.floor(Math.random() * navigationAssets.length);
      const asset = navigationAssets[randomIndex];

      await navigateToAsset(asset);
      return asset;
    } catch (error) {
      handleError(error, $t('errors.cannot_navigate_next_asset'));
      return;
    }
  };

  const onAssetsRemove = async (assetIds: string[]) => {
    if (assetViewerManager.asset && assetIds.includes(assetViewerManager.asset.id)) {
      await removeViewedAsset();
    }
  };

  const removeViewedAsset = async () => {
    const cursor =
      listedCursor && listedCursor.current.id === assetViewerManager.asset?.id ? listedCursor : assetCursor;
    const { current, nextAsset, previousAsset } = cursor;
    if (pageMap) {
      for (const state of Object.values(pageMap)) {
        if (state.status !== 'loaded') {
          continue;
        }

        const idx = state.assets.findIndex((a) => a.id === current.id);
        if (idx !== -1) {
          state.assets.splice(idx, 1);
          break;
        }
      }
    } else {
      const idx = assets.findIndex((a) => a.id === current.id);
      if (idx !== -1) {
        assets.splice(idx, 1);
      }
    }
    if (resolvedAssets.length === 0) {
      await goto(Route.photos());
    } else {
      await navigateToAsset(nextAsset ?? previousAsset);
    }
    onAssetRemove?.(current.id);
  };

  const assetMouseEventHandler = (asset: TimelineAsset | null) => {
    if (assetInteraction.selectionActive) {
      handleSelectAssetCandidates(asset);
    }
  };

  $effect(() => {
    if (!lastAssetMouseEvent) {
      assetInteraction.clearCandidates();
    }
  });

  $effect(() => {
    if (!keyboardManager.shift) {
      assetInteraction.clearCandidates();
    }
  });

  $effect(() => {
    if (keyboardManager.shift && lastAssetMouseEvent) {
      selectAssetCandidates(lastAssetMouseEvent);
    }
  });

  const assetCursor = $derived<AssetCursor>({
    current: assetViewerManager.asset!,
    nextAsset: getNextAsset(navigationAssets, assetViewerManager.asset),
    previousAsset: getPreviousAsset(navigationAssets, assetViewerManager.asset),
  });

  let listedCursor = $state<AssetCursor | undefined>();
  $effect(() => {
    if (navigationAssets.some(({ id }) => id === assetCursor.current?.id)) {
      listedCursor = assetCursor;
    }
  });
</script>

<OnEvents {onAssetUpdate} onAssetsDelete={onAssetsRemove} onAssetsArchive={onAssetsRemove} />
<AssetSelectionRotateShortcuts {assetInteraction} />

<svelte:window {@attach shortcuts(shortcutList)} />
<svelte:document onselectstart={onSelectStart} onscroll={() => updateSlidingWindow()} />

{#if resolvedAssets.length > 0}
  <div
    style:position="relative"
    style:height={effectiveContainerHeight + 'px'}
    style:width={geometry.containerWidth + 'px'}
  >
    {#each resolvedAssets as asset, index (asset.id + '-' + index)}
      {#if isInOrNearViewport(index)}
        <div class="absolute" style:overflow="clip" style={getStyle(index)}>
          {const currentAsset = $derived(toTimelineAsset(asset))}
          {const transcriptionMatch = $derived(transcriptionMatches?.get(asset.id))}
          <Thumbnail
            onClick={() => {
              if (assetInteraction.selectionActive) {
                handleSelectAssets(currentAsset);
                return;
              }
              if (transcriptionMatch && onOpenTranscriptionMatch) {
                onOpenTranscriptionMatch(asset.id, transcriptionMatch.selected);
                return;
              }
              void openAssetOrDocument(currentAsset);
            }}
            onSelect={() => handleSelectAssets(currentAsset)}
            onPreview={assetInteraction.selectionActive ? () => void navigateToAsset(asset) : undefined}
            onMouseEvent={() => assetMouseEventHandler(currentAsset)}
            {showArchiveIcon}
            asset={currentAsset}
            selected={assetInteraction.hasSelectedAsset(currentAsset.id)}
            selectionCandidate={assetInteraction.hasSelectionCandidate(currentAsset.id)}
            thumbnailWidth={geometry.getWidth(index)}
            thumbnailHeight={geometry.getHeight(index)}
            {transcriptionMatch}
            onSelectMoment={transcriptionMatch && onSelectTranscriptionMoment
              ? (match) => onSelectTranscriptionMoment(asset.id, match)
              : undefined}
            onLoadMoments={transcriptionMatch && onLoadTranscriptionMoments
              ? () => onLoadTranscriptionMoments(asset.id)
              : undefined}
          />
          {#if showAssetName && !isTimelineAsset(asset)}
            <div
              class="absolute bottom-0 w-full overflow-clip bg-slate-50/75 bg-linear-to-t p-1 text-center font-mono text-xs font-semibold text-ellipsis whitespace-pre-wrap dark:bg-slate-800/75"
            >
              {asset.originalFileName}
            </div>
          {/if}
        </div>
      {/if}
    {/each}

    {#each visibleLoadingPages as loadingPage (loadingPage.top)}
      <div class="absolute w-full" style="top: {loadingPage.top}px; height: {loadingPage.height}px">
        <div class="flex size-full animate-pulse items-center justify-center rounded-lg bg-gray-200 dark:bg-gray-700">
          <svg
            class="size-8 animate-spin text-gray-400 dark:text-gray-500"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
          >
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      </div>
    {/each}
  </div>
{/if}

<!-- Overlay Asset Viewer -->
{#if assetViewerManager.isViewing}
  <Portal target="body">
    {#await import('#lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
      <AssetViewer
        cursor={assetCursor}
        onRandom={handleRandom}
        onAssetChange={onAssetUpdate}
        onClose={() => {
          assetViewerManager.showAssetViewer(false);
          handlePromiseError(navigate({ targetRoute: 'current', assetId: null }));
        }}
      />
    {/await}
  </Portal>
{/if}
