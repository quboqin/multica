import { useEffect, useRef } from "react";
import { Pressable } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { matchAttachmentByURL } from "@multica/core/attachments/image-sequence";
import { attachmentDownloadPath } from "@multica/core/types/attachment-url";
import { documentImageOptions } from "@/data/queries/issues";
import { resolveAttachmentUrl } from "@/lib/attachment-url";
import { useLightbox } from "./lightbox-provider";
import { MarkdownImage, type MarkdownImageProps } from "./markdown-image";

export function DocumentImage({ documentId, ...props }: MarkdownImageProps & { documentId: string }) {
  const file = matchAttachmentByURL(props.uri, props.attachments);
  if (
    !file ||
    file.issue_id !== documentId ||
    !file.workspace_id ||
    file.download_url !== attachmentDownloadPath(file.id)
  ) {
    return <MarkdownImage {...props} />;
  }
  return (
    <ProtectedImage
      key={file.id}
      wsId={file.workspace_id}
      documentId={documentId}
      id={file.id}
      label={props.alt || file.filename}
    />
  );
}

interface ProtectedImageProps {
  wsId: string;
  documentId: string;
  id: string;
  label: string;
}

function ProtectedImage({ wsId, documentId, id, label }: ProtectedImageProps) {
  const { open } = useLightbox();
  const { data, isError, refetch } = useQuery(documentImageOptions(wsId, documentId, id));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The reader can stay on this page past the inline URL's lifetime. Recheck
  // access on tap and never fall back to cached data after a failed refresh.
  const showImage = async () => {
    const result = await refetch({ cancelRefetch: false, throwOnError: true }).catch(() => null);
    const uri = result?.isSuccess && resolveAttachmentUrl(result.data);
    if (mounted.current && uri) open(uri);
  };

  if (!data || isError) {
    return (
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={label}
        className="rounded-lg bg-muted aspect-video"
        onPress={showImage}
      />
    );
  }
  return <MarkdownImage uri={data} alt={label} onOpenProtected={showImage} />;
}
