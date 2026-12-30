import { X } from "lucide-react";
import type { ChatImage } from "../../types";

/** The pictures that go with the message, each with a button to remove it. */
export function ImageChips({
  images,
  onRemove,
}: {
  images: ChatImage[];
  onRemove: (index: number) => void;
}) {
  return (
    <div className="image-chips" data-testid="image-chips">
      {images.map((img, i) => (
        // The start of the data alone is not unique: two screenshots can share
        // it.
        <div
          className="image-chip"
          key={`${i}-${img.filename ?? ""}-${img.base64.slice(0, 32)}`}
          data-testid="image-chip"
        >
          <img
            src={`data:${img.mime};base64,${img.base64}`}
            alt={img.filename ?? `image ${i + 1}`}
            style={{
              maxWidth: 96,
              maxHeight: 96,
              objectFit: "cover",
              borderRadius: 4,
            }}
          />
          <div
            className="image-chip-meta"
            style={{ fontSize: 11, marginLeft: 6 }}
          >
            <div
              className="image-chip-name"
              style={{
                maxWidth: 140,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {img.filename ?? "image"}
            </div>
            <div className="image-chip-size" style={{ opacity: 0.7 }}>
              {(img.size_bytes / 1024).toFixed(0)} KB
            </div>
          </div>
          <button
            type="button"
            className="image-chip-remove"
            title="Remove"
            aria-label="Remove image"
            onClick={() => onRemove(i)}
            style={{ marginLeft: 4 }}
          >
            <X size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
