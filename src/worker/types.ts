export type Role = "admin" | "user";

export interface UserRecord {
  id: string;
  username: string;
  password_hash: string;
  role: Role;
  disabled: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export interface PublicUser {
  id: string;
  username: string;
  role: Role;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface SessionRecord {
  token_hash: string;
  user_id: string;
  csrf_token: string;
  created_at: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
}

export interface AuthContext {
  user: UserRecord;
  session: SessionRecord;
  sessionHash: string;
}

export interface SourceRow {
  id: string;
  type: "live" | "vod";
  name: string;
  adapter: string;
  input_kind: "builtin" | "url" | "text" | "upload";
  remote_url: string | null;
  enabled: number;
  priority: number;
  is_default: number;
  active_version_id: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  last_status: string;
  last_error: string | null;
}

export interface SourceChannelRow {
  id: string;
  version_id: string;
  channel_index: number;
  source_group: string;
  group_name: string;
  name: string;
  title: string;
  logo: string;
  line_count: number;
  lines_json: string;
}

export interface ChannelLine {
  url: string;
  headers?: Record<string, string>;
  kind?: "hls" | "progressive" | "unknown";
}

export interface ParsedChannel {
  sourceGroup: string;
  groupName: string;
  name: string;
  title: string;
  logo: string;
  lines: ChannelLine[];
}

export interface ParsedPlaylist {
  format: "m3u" | "txt";
  channels: ParsedChannel[];
  urlCount: number;
  warnings: string[];
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    disabled: Boolean(user.disabled),
    createdAt: user.created_at,
    updatedAt: user.updated_at,
    lastLoginAt: user.last_login_at,
  };
}

