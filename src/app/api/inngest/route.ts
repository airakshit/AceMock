import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { mergeEntities } from "@/inngest/functions/v1/merge-entities";
import { ocrPage } from "@/inngest/functions/v1/ocr-page";
import { extractDocument } from "@/inngest/functions/v1/extract-document";
import { preprocessPage } from "@/inngest/functions/v1/preprocess-page";
import { processPage } from "@/inngest/functions/v1/process-page";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    extractDocument,
    preprocessPage,
    processPage,
    mergeEntities,
    ocrPage,
  ],
});
