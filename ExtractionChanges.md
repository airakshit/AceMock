# Document Extraction After OCR
After fan-out OCR of individual pages we need to have a robust system for stitching all the entities, resolving incomplete questions, making questions standalone by feeding context etc. and make the system ready. 
So, I plan to write the entire system from scratch (after ocr-page).

## Problems To Solve

### Identifying the ordering and right set of files
A user can upload multiple pdfs, images containing different questions from different domains.
We cannot simply do path1==path2 and merge. Even though the path might be same, they might belong to different questions. We need to properly order the page data received from the ocr-page and merge them.
A user can upload almost 20 images that contain the 200 questions and solutions but we donot know
which one belongs to what.

We have to ensure questions are not duplicated. Also, two different questions with different paths are entirely possible. So, either one should be treated differently, they should not deduped.

