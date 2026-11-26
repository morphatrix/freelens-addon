import type { NetIface } from "./network";

/** Channel names of the storage content, upload, template and node network calls. */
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
  netList: "net:list",
  netCreate: "net:create",
  netUpdate: "net:update",
  netDelete: "net:delete",
  netApply: "net:apply",
  netRevert: "net:revert",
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

export interface NetListResult {
  ifaces: NetIface[];
  /** Pending diff of /etc/network/interfaces.new, present only while changes wait to be applied. */
  changes?: string;
  /** IPs of the host address of the connection (resolved by main); empty when unknown. */
  hostIps: string[];
}
