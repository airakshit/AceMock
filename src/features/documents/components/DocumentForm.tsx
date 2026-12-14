"use client";

import { Files, Loader2, Plus, X } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { layout } from "@/lib/design-system";
import { cn } from "@/lib/utils";
import { documentFormSchema, type DocumentFormData } from "../schemas";
import { FileDropzone } from "./FileDropzone";
import { CreateDocumentActionPayload } from "../dto/payloads";
import { CreateDocumentActionResponse } from "../dto/results";
import { ServerActionResult } from "@/features/shared/actions/types";
import { useDocumentUploaderContext } from "../uploads/document-uploader-provider";
import { computeFileSha256 } from "../uploads/upload-probe";
import {
  clearIdempotencyKey,
  CREATE_DOCUMENT_IDEMPOTENCY_SCOPE,
  getClientId,
  getOrCreateIdempotencyKey,
} from "../uploads/upload-identifiers";

/** Window event that makes the documents list refetch (see YourDocuments). */
const DOCUMENTS_REFRESH_EVENT = "documents:refresh";

interface DocumentFormProps {
  /**
   * Popup visibility — owned by the page-level nav (DocumentsNav): its
   * Create button opens this dialog.
   */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSumbitAction: (
    data: CreateDocumentActionPayload,
  ) => Promise<ServerActionResult<CreateDocumentActionResponse>>;
}

/**
 * DocumentForm — a PURE create form.
 *
 * It knows nothing about uploads: no progress, no pause/resume, no session
 * state. The moment the server accepts the create action it hands the
 * attempt to the provider (beginUploadSession) and closes — from then on
 * the upload lives entirely in the document card in the list below, which
 * shows the document as "uploading" with per-file live progress.
 */
export function DocumentForm({
  open,
  onOpenChange,
  onSumbitAction,
}: DocumentFormProps) {
  const [showDescription, setShowDescription] = useState(false);
  const [isCreatingDoc, setIsCreatingDoc] = useState(false);

  const { beginUploadSession, removeFile } = useDocumentUploaderContext();

  const form = useForm<DocumentFormData>({
    resolver: zodResolver(documentFormSchema),
    defaultValues: {
      title: "",
      description: "",
      files: [],
    },
  });

  const filesValue = form.watch("files");
  const totalFilesCount = filesValue.length;

  useEffect(() => {
    // Fresh form every time the popup opens.
    if (open) {
      form.reset({
        title: "",
        description: "",
        files: [],
      });
      setShowDescription(false);
    }
  }, [open, form]);

  const onSubmit = async (data: DocumentFormData) => {
    if (isCreatingDoc) return;
    if (data.files.length === 0) {
      toast.error("Please add at least one PDF or image file.");
      return;
    }

    /**
     * Content probes are computed from the selected files BEFORE the create
     * action — the server stores them, and later re-selects are verified
     * against the exact same fingerprint. This is the identity the session
     * remembers; filenames/sizes are never trusted for identity.
     */
    const probes = new Map<string, string>();
    const fileHandles = new Map<string, FileSystemFileHandle | null>();

    setIsCreatingDoc(true);
    try {
      for (const item of data.files) {
        const sha256 = await computeFileSha256(item.file);
        probes.set(item.clientFileId, sha256);
        fileHandles.set(item.clientFileId, item.fileHandle ?? null);
      }

      // One mixed list in the UI and one flat server payload — the server
      // derives each file's role from its MIME type.
      const filePayloads = data.files.map((item) => ({
        clientFileId: item.clientFileId,
        name: item.file.name,
        size: item.file.size,
        mimeType: item.file.type || "application/pdf",
        // `contentProbe` is the legacy alias kept until the server contract
        // is fully v2; both carry the whole-file SHA-256.
        contentProbe: probes.get(item.clientFileId) ?? "",
        contentSha256: probes.get(item.clientFileId) ?? "",
      }));

      const result = await onSumbitAction({
        title: data.title,
        description: data.description,
        files: filePayloads,
        clientId: getClientId(),
        idempotencyKey: getOrCreateIdempotencyKey(
          CREATE_DOCUMENT_IDEMPOTENCY_SCOPE,
        ),
      });

      if (!result.success) {
        toast.error(result.error.message);
        return;
      }

      // The create is committed; a later form submission is a new intent.
      clearIdempotencyKey(CREATE_DOCUMENT_IDEMPOTENCY_SCOPE);

      /**
       * 1. Automatically close the form and reset it immediately now that
       * the initial server action succeeded. Closing the form does not
       * stop the upload or request.
       */
      onOpenChange(false);
      form.reset({ title: "", description: "", files: [] });
      setShowDescription(false);

      /**
       * 2. Refresh the list so the newly created document (and its
       * server-owned upload session) appears immediately. The create
       * response no longer carries the full document DTO, so the card is
       * read back through the same query the list uses.
       */
      window.dispatchEvent(new Event(DOCUMENTS_REFRESH_EVENT));

      /**
       * 3. From here on the SERVER owns the attempt (upload session id, tokens,
       * TUS references). The provider persists identity metadata — never
       * bytes — acquires the cross-tab Web Lock and starts the coordinator
       * (heartbeats, ref-sync, per-file completion, session commit). The
       * form's job ends here: the card in the list takes over the display.
       * Run in background so dialog closure does not block or wait for bytes.
       */
      void beginUploadSession({
        documentId: result.data.documentId,
        sessionId: result.data.session.sessionId,
        title: data.title,
        description: data.description ?? null,
        files: data.files,
        probes,
        fileHandles,
        credentials: result.data.files,
        leaseEpoch: result.data.session.leaseEpoch ?? 0,
        onLocked: () => {},
      })
        .then((started) => {
          if (!started) {
            // Lock was unavailable (another tab owns this session). The
            // document still exists server-side — the list shows it, and a
            // refetch reconciles the card with the other tab's live truth.
            toast.info(
              "This upload is already running in another tab — progress is shown on its document card.",
            );
            window.dispatchEvent(new Event(DOCUMENTS_REFRESH_EVENT));
          }
        })
        .catch((uploadError) => {
          console.error("[DocumentForm] Background upload error:", uploadError);
        });
    } catch (error) {
      toast.error("Failed to create document upload.");
      console.error(error);
    } finally {
      setIsCreatingDoc(false);
    }
  };

  const handleRemoveDescription = () => {
    form.setValue("description", "");
    setShowDescription(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        // Closing never cancels anything — if an upload already started,
        // it continues in the background and lives on the document card.
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="font-semibold">Create Document</DialogTitle>
          <DialogDescription className="text-xs">
            Upload PDFs or images to build a practice set.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={form.handleSubmit(onSubmit)}
          className={cn(layout.fieldStack, "space-y-6")}
        >
          <FieldGroup className={layout.fieldStack}>
            {/* Title */}
            <Controller
              name="title"
              control={form.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid} className="min-w-0">
                  <FieldLabel htmlFor="title">Title</FieldLabel>

                  <Input
                    {...field}
                    id="title"
                    placeholder="e.g. Physics Mechanics Chapter 1"
                    aria-invalid={fieldState.invalid}
                    disabled={isCreatingDoc}
                  />

                  {fieldState.invalid && (
                    <FieldError errors={[fieldState.error]} />
                  )}
                </Field>
              )}
            />

            {/* Description */}
            {showDescription ? (
              <Controller
                name="description"
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field
                    data-invalid={fieldState.invalid}
                    className="min-w-0"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <FieldLabel htmlFor="description">
                        Description
                      </FieldLabel>

                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleRemoveDescription}
                        disabled={isCreatingDoc}
                        className="h-7 shrink-0 px-2 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3.5" />
                        <span className="hidden sm:inline text-xs">
                          Remove
                        </span>
                      </Button>
                    </div>

                    <Textarea
                      {...field}
                      id="description"
                      placeholder="Describe what this document contains..."
                      rows={3}
                      aria-invalid={fieldState.invalid}
                      disabled={isCreatingDoc}
                    />

                    {fieldState.invalid && (
                      <FieldError errors={[fieldState.error]} />
                    )}
                  </Field>
                )}
              />
            ) : (
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowDescription(true)}
                disabled={isCreatingDoc}
                className="w-full border-dashed sm:w-fit text-xs h-8"
              >
                <Plus className="size-3.5" />
                Add description
              </Button>
            )}

            {/* Files — one unified dropzone: PDFs and images together */}
            <Controller
              name="files"
              control={form.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid} className="min-w-0">
                  <FieldLabel htmlFor="files">Files</FieldLabel>

                  <FileDropzone
                    id="files"
                    label="Files"
                    title="Upload files"
                    accept="application/pdf,image/*"
                    icon={Files}
                    hints={
                      /*
                       * The allow-list as compact, scannable chips — the eye
                       * should catch "what's allowed" and "how big" without
                       * reading a sentence.
                       */
                      <div className="flex flex-wrap items-center justify-center gap-1.5">
                        <span className="inline-flex items-center gap-1 rounded-full bg-brand/10 px-2.5 py-0.5 text-[11px] font-semibold text-brand ring-1 ring-inset ring-brand/25">
                          <Files className="size-3" />
                          Only PDFs and Images
                        </span>

                        <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-semibold text-muted-foreground ring-1 ring-inset ring-border">
                          Max 50 MB per file
                        </span>
                      </div>
                    }
                    value={field.value}
                    onChange={field.onChange}
                    onFileRemoved={(clientFileId) =>
                      removeFile(clientFileId)
                    }
                    disabled={isCreatingDoc}
                    invalid={fieldState.invalid}
                  />

                  {fieldState.invalid && (
                    <FieldError errors={[fieldState.error]} />
                  )}
                </Field>
              )}
            />
          </FieldGroup>

          <Button
            type="submit"
            className="h-11 w-full text-sm font-semibold shadow-sm"
            disabled={isCreatingDoc || totalFilesCount === 0}
          >
            {isCreatingDoc ? (
              <>
                <Loader2 className="mr-2 size-4 animate-spin" />
                Creating...
              </>
            ) : (
              "Create"
            )}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
