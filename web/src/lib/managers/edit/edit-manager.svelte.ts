import TransformTool from '#lib/components/asset-viewer/editor/transform-tool/TransformTool.svelte';
import { transformManager } from '#lib/managers/edit/transform-manager.svelte.ts';
import { eventManager } from '#lib/managers/event-manager.svelte.ts';
import { queryClient } from '#lib/queries/client.ts';
import { QueryKeys } from '#lib/queries/query-keys.ts';
import { waitForWebsocketEvent } from '#lib/stores/websocket.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import {
  applyRotationSuggestion,
  AssetEditAction,
  dismissRotationSuggestion as dismissRotationSuggestionApi,
  editAsset,
  getAssetEdits,
  getAssetInfo,
  listRotationSuggestions,
  removeAssetEdits,
  type AssetEditsCreateDto,
  type AssetResponseDto,
} from '@immich/sdk';
import { ConfirmModal, modalManager, toastManager } from '@immich/ui';
import { mdiCropRotate } from '@mdi/js';
import type { Component } from 'svelte';

type EditAction = AssetEditsCreateDto['edits'][number];
export type EditActions = EditAction[];

const getRotateAngle = (edit: EditAction): number | undefined => {
  if (edit.action !== AssetEditAction.Rotate) {
    return undefined;
  }

  return (edit.parameters as { angle: number }).angle;
};

export interface EditToolManager {
  onActivate: (asset: AssetResponseDto, edits: EditActions) => Promise<void>;
  onDeactivate: () => void;
  resetAllChanges: () => Promise<void>;
  hasChanges: boolean;
  canReset: boolean;
  edits: EditAction[];
}

export enum EditToolType {
  Transform = 'transform',
}

interface EditTool {
  type: EditToolType;
  icon: string;
  component: Component;
  manager: EditToolManager;
}

export class EditManager {
  tools: EditTool[] = [
    {
      type: EditToolType.Transform,
      icon: mdiCropRotate,
      component: TransformTool,
      manager: transformManager,
    },
  ];

  currentAsset = $state<AssetResponseDto | null>(null);
  selectedTool = $state<EditTool | null>(null);

  // used to disable multiple confirm dialogs and mouse events while one is open
  isShowingConfirmDialog = $state(false);
  isApplyingEdits = $state(false);
  hasAppliedEdits = $state(false);

  hasUnsavedChanges = $derived(this.tools.some((t) => t.manager.hasChanges) && !this.hasAppliedEdits);
  canReset = $derived(this.tools.some((t) => t.manager.canReset));

  async closeConfirm(): Promise<boolean> {
    // Prevent multiple dialogs (usually happens with rapid escape key presses)
    if (this.isShowingConfirmDialog) {
      return false;
    }

    if (!this.hasUnsavedChanges) {
      return true;
    }

    this.isShowingConfirmDialog = true;

    const t = await getFormatter();

    const confirmed = await modalManager.show(ConfirmModal, {
      title: t('editor_discard_edits_title'),
      prompt: t('editor_discard_edits_prompt'),
      confirmText: t('editor_discard_edits_confirm'),
    });

    this.isShowingConfirmDialog = false;

    return confirmed;
  }

  reset() {
    for (const tool of this.tools) {
      tool.manager.onDeactivate?.();
    }
    this.selectedTool = this.tools[0];
  }

  async activateTool(toolType: EditToolType, asset: AssetResponseDto, edits: AssetEditsCreateDto) {
    this.hasAppliedEdits = false;
    if (this.selectedTool?.type === toolType) {
      return;
    }

    this.currentAsset = asset;

    this.selectedTool?.manager.onDeactivate?.();
    const newTool = this.tools.find((t) => t.type === toolType);
    if (newTool) {
      this.selectedTool = newTool;
      await newTool.manager.onActivate?.(asset, edits.edits);
    }
  }

  cleanup() {
    for (const tool of this.tools) {
      tool.manager.onDeactivate?.();
    }
    this.currentAsset = null;
    this.selectedTool = null;
  }

  async resetAllChanges() {
    for (const tool of this.tools) {
      await tool.manager.resetAllChanges();
    }
  }

  async applyEdits(save: (id: string, edits: EditActions) => Promise<unknown>): Promise<boolean> {
    this.isApplyingEdits = true;

    const edits = this.tools.flatMap((tool) => tool.manager.edits);
    if (!this.currentAsset) {
      return false;
    }

    const assetId = this.currentAsset.id;
    const t = await getFormatter();

    try {
      // Setup the websocket listener before sending the edit request
      const editCompleted = waitForWebsocketEvent('AssetEditReadyV2', (event) => event.asset.id === assetId, 10_000);

      await save(assetId, edits);

      await editCompleted;

      eventManager.emit('AssetEditsApplied', assetId);
      void queryClient.invalidateQueries({ queryKey: QueryKeys.assetOcr({ id: assetId }) });
      void queryClient.invalidateQueries({ queryKey: QueryKeys.faces({ id: assetId }) });

      toastManager.primary(t('editor_edits_applied_success'));
      this.hasAppliedEdits = true;

      return true;
    } catch {
      toastManager.danger(t('editor_edits_applied_error'));
      return false;
    } finally {
      this.isApplyingEdits = false;
    }
  }

  async #rotateAsset(assetId: string, angle: 90 | -90): Promise<AssetResponseDto> {
    const normalizedAngle = ((angle % 360) + 360) % 360;

    const currentEdits = await getAssetEdits({ id: assetId });
    let currentRotation = 0;
    const editsWithoutRotate: EditActions = [];

    for (const edit of currentEdits.edits) {
      const rotateAngle = getRotateAngle(edit);
      if (rotateAngle === undefined) {
        editsWithoutRotate.push(edit);
        continue;
      }

      currentRotation += rotateAngle;
    }

    const nextRotation = (((currentRotation + normalizedAngle) % 360) + 360) % 360;
    const edits: EditActions =
      nextRotation === 0
        ? editsWithoutRotate
        : [...editsWithoutRotate, { action: AssetEditAction.Rotate, parameters: { angle: nextRotation } }];

    const editCompleted = waitForWebsocketEvent('AssetEditReadyV2', (event) => event.asset.id === assetId, 10_000);

    await (edits.length === 0
      ? removeAssetEdits({ id: assetId })
      : editAsset({
          id: assetId,
          assetEditsCreateDto: {
            edits,
          },
        }));

    await editCompleted;

    eventManager.emit('AssetEditsApplied', assetId);

    const updatedAsset = await getAssetInfo({ id: assetId });
    eventManager.emit('AssetUpdate', updatedAsset);

    return updatedAsset;
  }

  async applyInstantRotate(asset: AssetResponseDto, angle: 90 | -90): Promise<boolean> {
    if (this.isApplyingEdits) {
      return false;
    }

    this.isApplyingEdits = true;

    const t = await getFormatter();

    try {
      await this.#rotateAsset(asset.id, angle);

      toastManager.success(t('editor_edits_applied_success'));
      this.hasAppliedEdits = true;

      return true;
    } catch {
      toastManager.danger(t('editor_edits_applied_error'));
      return false;
    } finally {
      this.isApplyingEdits = false;
    }
  }

  async applyInstantRotateBulk(assets: { id: string }[], angle: 90 | -90): Promise<void> {
    if (this.isApplyingEdits || assets.length === 0) {
      return;
    }

    this.isApplyingEdits = true;

    const t = await getFormatter();
    let succeeded = 0;
    let failed = 0;

    try {
      for (const { id } of assets) {
        try {
          await this.#rotateAsset(id, angle);
          succeeded++;
        } catch {
          failed++;
        }
      }
    } finally {
      this.isApplyingEdits = false;
    }

    if (failed === 0) {
      toastManager.success(t('rotated_count', { values: { count: succeeded } }));
    } else if (succeeded === 0) {
      toastManager.danger(t('editor_edits_applied_error'));
    } else {
      toastManager.warning(
        t('rotated_count_of_total', { values: { successCount: succeeded, totalCount: assets.length } }),
      );
    }
  }

  // AI rotation suggestions ride the server-side apply endpoint (which merges
  // the angle into the existing rotate edit through the same editAsset path),
  // then wait for the same completion event as an instant rotate.
  async #applySuggestedRotation(assetId: string): Promise<void> {
    const editCompleted = waitForWebsocketEvent('AssetEditReadyV2', (event) => event.asset.id === assetId, 10_000);

    await applyRotationSuggestion({ id: assetId, rotationSuggestionDismissDto: {} });
    await editCompleted;

    eventManager.emit('AssetEditsApplied', assetId);

    const updatedAsset = await getAssetInfo({ id: assetId });
    eventManager.emit('AssetUpdate', updatedAsset);
  }

  async applySuggestedRotation(assetId: string): Promise<boolean> {
    if (this.isApplyingEdits) {
      return false;
    }

    this.isApplyingEdits = true;

    const t = await getFormatter();

    try {
      await this.#applySuggestedRotation(assetId);
      toastManager.success(t('editor_edits_applied_success'));
      return true;
    } catch {
      toastManager.danger(t('editor_edits_applied_error'));
      return false;
    } finally {
      this.isApplyingEdits = false;
    }
  }

  async applySuggestedRotationBulk(assets: { id: string }[]): Promise<void> {
    if (this.isApplyingEdits || assets.length === 0) {
      return;
    }

    const t = await getFormatter();

    let pending;
    try {
      pending = await listRotationSuggestions();
    } catch {
      toastManager.danger(t('errors.unable_to_load_rotation_suggestions'));
      return;
    }

    const selected = new Set(assets.map(({ id }) => id));
    const targets = pending.filter((suggestion) => selected.has(suggestion.assetId));
    if (targets.length === 0) {
      toastManager.primary(t('rotation_suggestions_none_pending'));
      return;
    }

    this.isApplyingEdits = true;

    let succeeded = 0;
    let failed = 0;

    try {
      for (const { assetId } of targets) {
        try {
          await this.#applySuggestedRotation(assetId);
          succeeded++;
        } catch {
          failed++;
        }
      }
    } finally {
      this.isApplyingEdits = false;
    }

    if (failed === 0) {
      toastManager.success(t('rotated_count', { values: { count: succeeded } }));
    } else if (succeeded === 0) {
      toastManager.danger(t('editor_edits_applied_error'));
    } else {
      toastManager.warning(
        t('rotated_count_of_total', { values: { successCount: succeeded, totalCount: targets.length } }),
      );
    }
  }

  async dismissRotationSuggestion(assetId: string): Promise<boolean> {
    const t = await getFormatter();

    try {
      await dismissRotationSuggestionApi({ id: assetId, rotationSuggestionDismissDto: {} });
      return true;
    } catch {
      toastManager.danger(t('errors.unable_to_dismiss_rotation_suggestion'));
      return false;
    }
  }
}

export const editManager = new EditManager();
