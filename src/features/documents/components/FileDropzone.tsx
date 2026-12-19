"use client";

import {
  CheckCircle2,
  CircleAlert,
  File,
  FileText,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";

import { useRef, useState, useEffect, type ComponentType, type DragEvent } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { DocumentFileItem } from "../schemas";
import { validateFileSelection } from "../file-validation";
import { createClientFileId } from "../uploads/upload-identifiers";
import { captureFileHandleFromDropItem } from "../uploads/upload-session-storage";
import type { FileProgressState } from "../uploads/upload.types";
import { formatBytes } from "../utils";
import { CameraPicker } from "./CameraPicker";

/** Structural types for the File System Access picker (TS DOM lib versions differ). */
interface ShowOpenFilePickerOptions {
  multiple?: boolean;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
}

/**
 * Filter proposal for the FS Access picker, derived from the dropzone's
 * `accept` (a comma-separated MIME list, e.g. "application/pdf,image/*").
 *
 * ONE descriptor with a COMBINED accept map — separate descriptors make
 * Windows/macOS dialogs show a filter dropdown that defaults to the first
 * entry (PDF), hiding the images. A single entry lists every allowed type
 * at once, so the file manager shows PDFs and images together.
 */
function buildPickerTypes(
  accept: string,
  description: string,
): ShowOpenFilePickerOptions["types"] {
  const acceptMap: NonNullable<
    ShowOpenFilePickerOptions["types"]
  >[number]["accept"] = {};

  for (const mime of accept.split(",").map((value) => value.trim())) {
    if (mime === "application/pdf") {
      acceptMap["application/pdf"] = [".pdf"];
    } else if (mime.startsWith("image/")) {
      acceptMap["image/*"] = [
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".bmp",
        ".avif",
      ];
    }
    // Unknown mimes are skipped here; the form schema still validates the
    // picked File (its type/size refinements run on submit).
  }

  if (Object.keys(acceptMap).length === 0) return undefined;

  return [{ description, accept: acceptMap }];
}

interface FileDropzoneProps {
  id: string;
  label: string;
  title: string;
  description?: string;
  /**
   * Eye-catchers rendered under the title in the empty state (compact
   * badge-style chips). Takes precedence over `description` when set, so
   * the allow-list reads as scannable pills rather than a sentence.
   */
  hints?: React.ReactNode;
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  icon: ComponentType<{
    className?: string;
  }>;

  /**
   * React Hook Form owns this value array of DocumentFileItems ({ clientFileId, file }).
   */
  value: DocumentFileItem[];

  /**
   * React Hook Form setter.
   */
  onChange: (items: DocumentFileItem[]) => void;

  /**
   * Called after new files are selected or dropped.
   * Synchronizes files into Uppy using clientFileId.
   */
  onFilesAdded?: (addedItems: DocumentFileItem[]) => void;

  /**
   * Called when a file is removed by clientFileId.
   */
  onFileRemoved?: (clientFileId: string) => void;

  /**
   * Live upload progress map keyed by clientFileId.
   */
  uploadStates?: Record<string, FileProgressState>;

  /**
   * File upload control handlers.
   */
  onPauseFile?: (clientFileId: string) => void;
  onResumeFile?: (clientFileId: string) => void;
  onRetryFile?: (clientFileId: string) => void;

  invalid?: boolean;
  numbered?: boolean;
}

export function FileDropzone({
  id,
  label,
  title,
  description,
  hints,
  accept,
  multiple = true,
  disabled = false,
  icon: Icon,
  value,
  onChange,
  onFilesAdded,
  onFileRemoved,
  uploadStates,
  onPauseFile,
  onResumeFile,
  onRetryFile,
  invalid,
  numbered,
}: FileDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Keep the latest controlled value available to async drop-handle
  // resolution and rapid consecutive selections. Synced via effect so we
  // don't mutate a ref during render.
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  /**
   * Preferred picker flow: the File System Access picker (Chromium).
   * Unlike the legacy `<input type="file">` — which structurally CANNOT
   * yield handles for picked files — `showOpenFilePicker` returns
   * restorable `FileSystemFileHandle`s, so a click-uploaded file can be
   * re-opened by a later session without user re-selection. Everywhere
   * the API is unavailable (Firefox, Safari, mobile) the legacy hidden
   * input is used and those files take the probe-verified re-select
   * fallback on resume.
   */
  const openPicker = async () => {
    if (disabled) return;

    const showOpenFilePicker = (
      window as unknown as {
        showOpenFilePicker?: (
          options?: ShowOpenFilePickerOptions,
        ) => Promise<FileSystemFileHandle[]>;
      }
    ).showOpenFilePicker;

    if (typeof showOpenFilePicker !== "function") {
      inputRef.current?.click();
      return;
    }

    try {
      const handles = await showOpenFilePicker({
        multiple,
        types: buildPickerTypes(accept, label),
      });

      const picked = await Promise.all(
        handles.map(async (handle) => ({
          handle,
          file: await handle.getFile(),
        })),
      );
      if (picked.length === 0) return;

      processRawFiles(
        picked.map((entry) => entry.file),
        picked.map((entry) => Promise.resolve(entry.handle)),
      );
    } catch (error) {
      // User dismissed the picker — a deliberate, silent no-op.
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      // Anything else: fall back to the legacy input so files can still
      // be picked (they will resume through the re-select fallback).
      inputRef.current?.click();
    }
  };

  const processRawFiles = (
    rawFiles: FileList | File[],
    handlePromises: Array<Promise<FileSystemFileHandle | null>>,
  ) => {
    const fileList = Array.from(rawFiles);
    if (fileList.length === 0) return;

    /**
     * Fast feedback BEFORE any async work: empty/type/size/count checks.
     * The server repeats every check; this only saves the user a round-trip.
     */
    const currentItems = valueRef.current;
    const existingFiles = multiple
      ? currentItems.map((item) => item.file)
      : [];
    const { acceptedIndexes, errors } = validateFileSelection(
      existingFiles,
      fileList,
    );

    for (const message of errors) {
      toast.error(message);
    }

    if (acceptedIndexes.length === 0) return;

    const acceptedFiles = acceptedIndexes.map((index) => fileList[index]);
    const acceptedHandlePromises = acceptedIndexes.map(
      (index) => handlePromises[index] ?? Promise.resolve(null),
    );

    /**
     * Handles are obtained from the DataTransferItem synchronously during
     * the drop event itself (the items are invalidated when the handler
     * returns) — they are awaited here, in the microtask right after.
     * Only the handle (metadata) is kept; bytes never leave memory.
     */
    void Promise.all(
      acceptedHandlePromises.map((promise) => promise.catch(() => null)),
    ).then((resolvedHandles) => {
      const newItems: DocumentFileItem[] = acceptedFiles.map((file, index) => ({
        clientFileId: createClientFileId(),
        file,
        fileHandle: resolvedHandles[index] ?? null,
      }));

      const latestItems = valueRef.current;
      const updatedValue = multiple ? [...latestItems, ...newItems] : newItems;
      valueRef.current = updatedValue;
      onChange(updatedValue);
      onFilesAdded?.(newItems);
    });
  };

  const handleFileInputChange = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    if (event.target.files) {
      processRawFiles(event.target.files, []);
      event.target.value = "";
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!disabled && !isDragging) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(false);

    if (disabled) return;

    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      // Capture File System Access handles synchronously — one per dropped
      // file. Each promise is created NOW (inside the event); resolution
      // happens in processRawFiles afterwards.
      const items = Array.from(event.dataTransfer.items ?? []).filter(
        (item) => item.kind === "file",
      );
      const handlePromises = items.map((item) =>
        captureFileHandleFromDropItem(item),
      );

      processRawFiles(event.dataTransfer.files, handlePromises);
    }
  };

  const removeFile = (clientFileId: string) => {
    onChange(value.filter((item) => item.clientFileId !== clientFileId));
    onFileRemoved?.(clientFileId);
  };

  const hiddenInput = (
    <Input
      id={id}
      ref={inputRef}
      type="file"
      accept={accept}
      multiple={multiple}
      disabled={disabled}
      className="hidden"
      onClick={(event) => event.stopPropagation()}
      onChange={handleFileInputChange}
    />
  );

  if (value.length === 0) {
    return (
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        onClick={openPicker}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onKeyDown={(event) => {
          if ((event.key === "Enter" || event.key === " ") && !disabled) {
            event.preventDefault();
            openPicker();
          }
        }}
        className={cn(
          "group relative flex w-full min-w-0 flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center transition-all duration-200 cursor-pointer select-none",
          isDragging
            ? "border-brand bg-brand/5 shadow-inner scale-[0.99]"
            : "border-muted-foreground/25 hover:border-brand/50 hover:bg-muted/40",
          invalid && "border-destructive/80 bg-destructive/5",
          disabled &&
            "cursor-not-allowed opacity-60 hover:bg-transparent hover:border-muted-foreground/25",
        )}
      >
        <div className="flex flex-col items-center justify-center gap-4 px-4 py-6">
          <div className="flex size-12 items-center justify-center rounded-xl border bg-background/80 shadow-xs transition-transform group-hover:scale-105">
            <Icon className="size-5 text-brand" />
          </div>

          <div className="space-y-2">
            <p className="text-sm font-semibold tracking-tight">{title}</p>
            {hints ??
              (description ? (
                <p className="text-xs text-muted-foreground max-w-xs">
                  {description}
                </p>
              ) : null)}
          </div>

          {/*
           * The ONLY two actions this zone offers: browse the file manager
           * (same as clicking the zone itself) and — phones only — a direct
           * camera capture. Nothing else; no duplicate entry points.
           */}
          <div className="flex items-center justify-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              className="shadow-2xs"
              onClick={(event) => {
                event.stopPropagation();
                openPicker();
              }}
            >
              <Upload className="mr-2 size-3.5" />
              Browse files
            </Button>

            <div className="sm:hidden">
              <CameraPicker
                disabled={disabled}
                onFilesSelected={(files) => processRawFiles(files, [])}
              />
            </div>
          </div>

          <p className="text-[11px] text-muted-foreground/80">
            or drag &amp; drop them here
          </p>
        </div>

        {hiddenInput}
      </div>
    );
  }

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "w-full min-w-0 space-y-3 rounded-xl border p-3.5 bg-card transition-all",
        isDragging && "border-primary bg-primary/5 shadow-inner",
        invalid && "border-destructive/80 bg-destructive/5",
      )}
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2">
          <p className="text-sm font-semibold text-foreground">{label}</p>
          <Badge variant="secondary" className="text-xs font-mono">
            {value.length} {value.length === 1 ? "file" : "files"}
          </Badge>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={openPicker}
          aria-label={`Add more ${label.toLowerCase()}`}
          className="h-8 shrink-0 gap-1.5 px-2.5 text-xs shadow-2xs"
        >
          <Upload className="size-3.5" />
          <span>Add more</span>
        </Button>

        {hiddenInput}
      </div>

      <div className="space-y-2 max-h-85 overflow-y-auto pr-1">
        {value.map((item, index) => {
          const uploadState = uploadStates?.[item.clientFileId];
          const status = uploadState?.status || "idle";
          const percentage = uploadState?.percentage ?? 0;
          const isUploading = status === "uploading";
          const isPaused = status === "paused";
          const isComplete = status === "success";
          const hasError = status === "error";

          // Mixed-dropzone rows show their own type icon instead of the
          // zone's generic one (PDF vs image at a glance).
          const RowIcon =
            item.file.type === "application/pdf"
              ? FileText
              : item.file.type.startsWith("image/")
                ? ImageIcon
                : File;

          return (
            <div
              key={item.clientFileId}
              className={cn(
                "group relative flex flex-col gap-2 rounded-lg border bg-background p-3 transition-all",
                isUploading && "border-primary/40 bg-primary/5",
                isComplete && "border-success/30 bg-success/5",
                hasError && "border-destructive/50 bg-destructive/5",
              )}
            >
              <div className="flex items-center gap-3">
                {numbered && (
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-muted-foreground font-mono">
                    {index + 1}
                  </span>
                )}

                <div className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40">
                  <RowIcon className="size-4 text-muted-foreground" />
                </div>

                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <p
                            className="truncate text-xs font-medium text-foreground cursor-default"
                            title={item.file.name}
                          />
                        }
                      >
                        {item.file.name}
                      </TooltipTrigger>
                      <TooltipContent
                        side="top"
                        align="start"
                        className="max-w-xs sm:max-w-sm break-all text-xs font-medium"
                      >
                        {item.file.name}
                      </TooltipContent>
                    </Tooltip>

                    {/* Status Badge */}
                    {status === "preparing" && (
                      <Badge
                        variant="outline"
                        className="gap-1 text-[10px] py-0 px-1.5 h-5 text-info border-info/30 bg-info/10"
                      >
                        <Loader2 className="size-3 animate-spin" />
                        Preparing
                      </Badge>
                    )}

                    {isUploading && (
                      <Badge
                        variant="default"
                        className="gap-1 text-[10px] py-0 px-1.5 h-5 bg-primary font-mono"
                      >
                        <Loader2 className="size-2.5 animate-spin" />
                        {percentage}%
                      </Badge>
                    )}

                    {isPaused && (
                      <Badge
                        variant="secondary"
                        className="gap-1 text-[10px] py-0 px-1.5 h-5 text-warning bg-warning/10"
                      >
                        <Pause className="size-2.5" />
                        Paused
                      </Badge>
                    )}

                    {isComplete && (
                      <Badge
                        variant="outline"
                        className="gap-1 text-[10px] py-0 px-1.5 h-5 text-success border-success/30 bg-success/10"
                      >
                        <CheckCircle2 className="size-3" />
                        Done
                      </Badge>
                    )}

                    {hasError && (
                      <Badge
                        variant="destructive"
                        className="gap-1 text-[10px] py-0 px-1.5 h-5"
                      >
                        <CircleAlert className="size-3" />
                        Error
                      </Badge>
                    )}

                    {status === "idle" && (
                      <span className="text-[11px] text-muted-foreground font-mono">
                        {formatBytes(item.file.size)}
                      </span>
                    )}
                  </div>

                  {/* Detailed status subtitle */}
                  {uploadState && (isUploading || isPaused) && (
                    <p className="text-[11px] text-muted-foreground font-mono">
                      {formatBytes(uploadState.bytesUploaded)} /{" "}
                      {formatBytes(uploadState.bytesTotal)}
                    </p>
                  )}

                  {hasError && (
                    <p className="text-[11px] text-destructive truncate">
                      {uploadState?.error || "Upload failed"}
                    </p>
                  )}
                </div>

                {/* Control Action Buttons */}
                <div className="flex items-center gap-1 shrink-0">
                  {isUploading && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      title="Pause upload"
                      onClick={() => onPauseFile?.(item.clientFileId)}
                    >
                      <Pause className="size-3.5 text-muted-foreground" />
                    </Button>
                  )}

                  {isPaused && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      title="Resume upload"
                      onClick={() => onResumeFile?.(item.clientFileId)}
                    >
                      <Play className="size-3.5 text-primary" />
                    </Button>
                  )}

                  {hasError && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-destructive hover:text-destructive"
                      title="Retry upload"
                      onClick={() => onRetryFile?.(item.clientFileId)}
                    >
                      <RotateCcw className="size-3.5" />
                    </Button>
                  )}

                  {!disabled && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-muted-foreground hover:text-destructive transition-colors"
                      title="Remove file"
                      onClick={() => removeFile(item.clientFileId)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {/* Progress bar line */}
              {(isUploading || isPaused || isComplete) && (
                <div className="w-full pt-1">
                  <Progress value={percentage} className="h-1.5 w-full" />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
