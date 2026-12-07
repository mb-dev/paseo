import { requireOptionalNativeModule } from "expo-modules-core";
import { Alert, AppState } from "react-native";
import { i18n } from "@/i18n/i18next";
import { persistAttachmentFromFileUri } from "@/attachments/service";
import { checkpointDraftPersistStorage, useDraftStore } from "@/stores/draft-store";
import { isNative } from "@/constants/platform";

interface CameraModule {
  launch(draftKey: string): Promise<void>;
  results(): Promise<string[]>;
  acknowledge(id: string): Promise<boolean>;
}

interface Capture {
  id: string;
  draftKey: string;
  startedAt: number;
  uri: string;
  error?: string;
}

export const draftCamera = isNative
  ? requireOptionalNativeModule<CameraModule>("PaseoCamera")
  : null;

export async function restoreCapturedPhoto(capture: Capture) {
  if (capture.error) {
    Alert.alert(
      i18n.t("imageAttachmentPicker.errorTitle"),
      i18n.t("imageAttachmentPicker.failedToCapture"),
    );
    return;
  }
  const { draftKey, id, uri } = capture;
  const store = useDraftStore.getState();
  await store.hydrateDraftInput({ draftKey });
  const finalized = () => {
    const record = useDraftStore.getState().drafts[draftKey];
    return record && record.lifecycle !== "active" && record.updatedAt >= capture.startedAt;
  };
  if (finalized()) return;
  const alreadyAttached = store
    .getDraftInput(draftKey)
    ?.attachments.some((item) => item.kind === "image" && item.metadata.id === id);
  if (!alreadyAttached) {
    const metadata = await persistAttachmentFromFileUri({ id, uri, mimeType: "image/jpeg" });
    if (finalized()) return;
    store.updateDraftInput({
      draftKey,
      update: (draft) => ({
        ...draft,
        attachments: [...draft.attachments, { kind: "image", metadata }],
      }),
    });
  }
  await checkpointDraftPersistStorage();
}

// The camera activity publishes its result before returning to Paseo. Its file survives
// a new JS runtime. Serialize startup, hydration and foreground drains of the same inbox.
let pending = Promise.resolve();
export function bindCameraRecovery() {
  const camera = draftCamera;
  if (!camera) return;
  const restoreResults = async () => {
    for (const entry of await camera.results()) {
      try {
        const capture: Capture = JSON.parse(entry);
        await restoreCapturedPhoto(capture);
        await camera.acknowledge(capture.id);
      } catch (error) {
        console.warn("[Camera] Failed to restore capture", error);
      }
    }
  };
  const drain = () => {
    if (!useDraftStore.persist.hasHydrated()) return;
    pending = pending
      .then(restoreResults)
      .catch((error) => console.warn("[Camera] Failed to read captures", error));
  };
  const unsubscribe = useDraftStore.persist.onFinishHydration(drain);
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") drain();
  });
  drain();
  return () => {
    unsubscribe();
    subscription.remove();
  };
}
