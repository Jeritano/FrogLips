import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  fenceAttachment,
  skippedAttachment,
} from "../../lib/agent-loop/outside-text";
import { recordAttachment } from "../../lib/agent-loop/pasted-text";
import { MAX_IMAGES_PER_MESSAGE } from "../../lib/model-capabilities";
import type { ChatImage } from "../../types";
import { fileToScrubbedPng, IMAGE_FILE_BYTES, IMAGE_MIME_RE } from "./images";

/** Text and attached files together; the most the backend takes in a message. */
const MAX_TOTAL_BYTES = 1_048_576;

/**
 * Files added to the message by dropping, pasting or picking. Pictures go with
 * the message as pictures; the text of other files is added to its text.
 */
export function useAttachments({
  text,
  setText,
  visionOK,
  noVisionHint,
}: {
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  visionOK: boolean;
  /** Said when pictures are refused because the model cannot see them. */
  noVisionHint: string;
}) {
  const [images, setImages] = useState<ChatImage[]>([]);
  // The latest value, for code that resumes after an await.
  const imagesRef = useRef(images);
  imagesRef.current = images;
  /** Why something was not added, shown for a few seconds. */
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000 + note.length * 50);
    return () => clearTimeout(t);
  }, [note]);
  /** Batches of files still being read; sending waits for them. */
  const readingRef = useRef(0);
  const [reading, setReading] = useState(0);

  async function addFiles(files: File[]) {
    readingRef.current++;
    setReading(readingRef.current);
    try {
      const imageFiles = files.filter((f) => IMAGE_MIME_RE.test(f.type));
      const otherFiles = files.filter((f) => !IMAGE_MIME_RE.test(f.type));
      const notes = [
        ...(await addPictures(imageFiles)),
        ...(await addTexts(otherFiles)),
      ];
      if (notes.length > 0) setNote(notes.join(" "));
    } finally {
      readingRef.current--;
      setReading(readingRef.current);
    }
  }

  /** Returns what to tell the user about the ones left out. */
  async function addPictures(files: File[]): Promise<string[]> {
    if (files.length === 0) return [];
    if (!visionOK) return [noVisionHint];
    const slotsLeft = MAX_IMAGES_PER_MESSAGE - images.length;
    const accepted: ChatImage[] = [];
    const unread: string[] = [];
    let rejectedSlots = 0;
    for (const f of files) {
      if (accepted.length >= slotsLeft) {
        rejectedSlots++;
        continue;
      }
      if (f.size > IMAGE_FILE_BYTES) {
        unread.push(f.name);
        continue;
      }
      try {
        const { base64, size_bytes } = await fileToScrubbedPng(f);
        accepted.push({
          base64,
          mime: "image/png",
          filename: f.name,
          size_bytes,
        });
      } catch {
        unread.push(f.name);
      }
    }
    // Another paste may have filled slots while these were encoding.
    const room = Math.max(0, MAX_IMAGES_PER_MESSAGE - imagesRef.current.length);
    const fits = accepted.slice(0, room);
    rejectedSlots += accepted.length - fits.length;
    if (fits.length > 0) {
      imagesRef.current = [...imagesRef.current, ...fits];
      setImages((prev) => [...prev, ...fits]);
    }
    const notes: string[] = [];
    if (unread.length > 0) notes.push(`Could not open ${unread.join(", ")}.`);
    if (rejectedSlots > 0)
      notes.push(
        `A message takes up to ${MAX_IMAGES_PER_MESSAGE} pictures; ${rejectedSlots} left out.`,
      );
    return notes;
  }

  /** Returns what to tell the user about the ones left out. */
  async function addTexts(files: File[]): Promise<string[]> {
    const enc = new TextEncoder();
    let usedBytes = enc.encode(text).length;
    let added = "";
    const notText: string[] = [];
    for (const f of files) {
      const headerEst = f.name.length + 96;
      if (usedBytes + f.size + headerEst > MAX_TOTAL_BYTES) {
        added += skippedAttachment(f.name);
        continue;
      }
      try {
        const content = await f.text();
        if (content.includes("\u0000")) {
          notText.push(f.name);
          continue;
        }
        // Each file gets its own random block id, so text inside it cannot
        // end the block; its sites are recorded as not named by the user.
        const chunk = fenceAttachment(f.name, content);
        const chunkBytes = enc.encode(chunk).length;
        if (usedBytes + chunkBytes > MAX_TOTAL_BYTES) {
          added += skippedAttachment(f.name);
          continue;
        }
        recordAttachment(content);
        added += chunk;
        usedBytes += chunkBytes;
      } catch {
        notText.push(f.name);
      }
    }
    if (added) setText((t) => t + added);
    if (notText.length === 0) return [];
    return [
      `${notText.join(", ")}: only text files and pictures can be attached. For a PDF, add its folder on the Knowledge page.`,
    ];
  }

  return {
    images,
    setImages,
    removeImage: (index: number) =>
      setImages((prev) => prev.filter((_, i) => i !== index)),
    addFiles,
    /** Files are being read right now, also before that is drawn. */
    isReading: () => readingRef.current > 0,
    reading: reading > 0,
    note,
    setNote,
  };
}
