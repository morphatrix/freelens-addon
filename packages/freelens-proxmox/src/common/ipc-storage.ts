/** Channel names of the storage content, upload and template calls. */
export const IPC_STORAGE = {
  contentList: "storage:content",
  contentDelete: "storage:content-delete",
  isoPick: "storage:iso-pick",
  isoUpload: "storage:iso-upload",
  uploadCancel: "storage:upload-cancel",
  evUploadProgress: "ev:upload-progress",
  downloadUrl: "storage:download-url",
  urlMetadata: "storage:url-metadata",
  aplList: "apl:list",
  aplDownload: "apl:download",
} as const;

export interface UploadProgress {
  uploadId: string;
  sent: number;
  size: number;
}

export interface IsoPick {
  token: string;
  name: string;
  size: number;
}

export interface UrlMetadata {
  filename?: string;
  size?: number;
  mimetype?: string;
}

export interface DownloadUrlRequest {
  url: string;
  filename: string;
  content: "iso" | "vztmpl";
  checksum?: string;
  algorithm?: string;
  verifyCertificates: boolean;
}
