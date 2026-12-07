import { beforeEach, expect, it, vi } from "vitest";
import { useDraftStore } from "@/stores/draft-store";
import { restoreCapturedPhoto } from "./camera-recovery";

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("@/attachments/service", () => ({
  garbageCollectAttachments: async () => {},
  persistAttachmentFromFileUri: async ({ id, uri }: { id: string; uri: string }) => ({
    id,
    storageType: "native-file",
    storageKey: uri,
    mimeType: "image/jpeg",
    createdAt: 1,
  }),
}));

const capture = { draftKey: "A", id: "photo-one", startedAt: 1, uri: "file:///camera/photo.jpg" };

beforeEach(() => useDraftStore.setState({ drafts: {} }));

it("reattaches to the originating draft exactly once across redelivery", async () => {
  const store = useDraftStore.getState();
  store.editDraftText({ draftKey: "A", text: "original prompt" });
  store.editDraftText({ draftKey: "B", text: "second prompt" });
  await restoreCapturedPhoto(capture);
  await restoreCapturedPhoto(capture);
  expect(store.getDraftInput("A")).toMatchObject({
    text: "original prompt",
    attachments: [{ kind: "image", metadata: { id: capture.id } }],
  });
  expect(store.getDraftInput("B")).toEqual({ text: "second prompt", attachments: [] });
});

it("discards a result if the user sent the draft while the camera was away", async () => {
  const store = useDraftStore.getState();
  store.editDraftText({ draftKey: "A", text: "original prompt" });
  store.clearDraftInput({ draftKey: "A", lifecycle: "sent" });
  await restoreCapturedPhoto(capture);
  expect(store.getDraftInput("A")).toBeUndefined();
});
