/**
 * Subscription sign-in UI: the terms checklist, the role-use switch and the
 * sign-in step itself (open the official login page → paste back the result).
 *
 * One shared component, driven by a per-provider config — ChatGPT and Claude
 * differ in endpoints, paste-back format and wording only.
 */

import { Alert, Badge, Box, Button, Checkbox, Code, Group, List, Stack, Switch, Text, TextInput, ThemeIcon } from "@mantine/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { IconAlertTriangle, IconBrandOpenai, IconCheck, IconExternalLink, IconLink, IconLogin2 } from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import { useState } from "react";
import { notify } from "@/components/notify";
import { RelativeTime } from "@/components/RelativeTime";
import { api } from "@/lib/api";
import { llmErrorText } from "./llmErrors";
import type { ProviderAccount } from "./llmApi";
import { MONO_INPUT } from "./fields";
import type { ProviderSpec } from "./profileModel";
import classes from "./models.module.css";

export interface SubscriptionSignInConfig {
  /** Short brand name used in texts, e.g. "ChatGPT" / "Claude". */
  brand: string;
  /** OAuth provider slug used in the admin API path. */
  provider: "chatgpt" | "claude";
  /** Icon used in the status box and the sign-in button. */
  Icon: ComponentType<{ size?: number | string }>;
  /** What the operator pastes back after signing in. */
  pastePlaceholder: string;
  looksRight: (v: string) => boolean;
  wrongPasteHint: string;
  /** Description of step 2 (what to copy, what the browser shows). */
  pasteInstructions: ReactNode;
  successNotify: (email: string) => string;
  notes: string[];
}

export const SUBSCRIPTION_SIGN_IN: Record<string, SubscriptionSignInConfig> = {
  chatgpt: {
    brand: "ChatGPT",
    provider: "chatgpt",
    Icon: IconBrandOpenai,
    pastePlaceholder: "http://127.0.0.1:1455/auth/callback?code=…&state=…",
    looksRight: (v) => /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback\?/.test(v.trim()),
    wrongPasteHint: "這看起來不是登入後的網址",
    pasteInstructions: (
      <>
        登入完成後，瀏覽器會跳到 <Code>http://127.0.0.1:1455/auth/callback</Code> 並顯示「無法連線」——這是正常的（伺服器不在你的電腦上）。請複製網址列的<b>完整網址</b>貼在這裡。
      </>
    ),
    successNotify: (email) => `已連線 ChatGPT 帳號 ${email}`,
    notes: [
      "登入連結 15 分鐘內有效，且只能使用一次。",
      "Token 只存在伺服器，不會顯示在任何畫面或匯出檔中；要中斷連線，刪除此帳號並到 ChatGPT 設定移除授權。",
    ],
  },
  claude_subscription: {
    brand: "Claude",
    provider: "claude",
    Icon: IconLogin2,
    pastePlaceholder: "code#state",
    looksRight: (v) => {
      const t = v.trim();
      return /^https?:\/\//i.test(t) || /^[^\s#]+#[^\s#]+$/.test(t) || t.length >= 8;
    },
    wrongPasteHint: "這看起來不是登入後的 code 或網址",
    pasteInstructions: (
      <>
        登入完成後，瀏覽器會停在 Anthropic 的頁面上，並顯示一串 <Code>code#state</Code>。請複製這串 <b>code#state</b>（或完整網址）貼在這裡。
      </>
    ),
    successNotify: (email) => `已連線 Claude 帳號 ${email}`,
    notes: [
      "登入連結 15 分鐘內有效，且只能使用一次。",
      "Token 只存在伺服器，不會顯示在任何畫面或匯出檔中；要中斷連線，刪除此帳號並到 Claude 設定移除授權。",
      "第三方應用使用 Claude 方案額度可能被以額外用量（extra usage）計費，不在方案內；請確認 Anthropic 條款與帳號設定。",
    ],
  },
};

/** Terms the operator must accept, one checkbox each, before signing in. */
export function SubscriptionTerms({ spec, accepted, onChange }: { spec: ProviderSpec; accepted: boolean[]; onChange: (next: boolean[]) => void }) {
  const items = spec.warnings ?? [];
  return (
    <Alert color="amber" icon={<IconAlertTriangle size={18} />} title="使用前請逐條確認" p="sm">
      <Stack gap={8} mt={4}>
        {items.map((w, i) => (
          <Checkbox
            key={i}
            size="xs"
            checked={Boolean(accepted[i])}
            onChange={(e) => {
              const next = [...accepted];
              next[i] = e.currentTarget.checked;
              onChange(next);
            }}
            label={<Text fz="xs">{w}</Text>}
          />
        ))}
      </Stack>
    </Alert>
  );
}

/** Whether role traffic (analysis jobs) may use this account — off by default. */
export function RoleUseSwitch({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Switch
      checked={value}
      onChange={(e) => onChange(e.currentTarget.checked)}
      label="允許角色正式使用（藥品仿單分析）"
      description="關閉時，這個帳號的模型只能手動測試，不會被分析工作的 Profile 使用。開啟前請確認不會送出可識別的病患資料。"
    />
  );
}

/**
 * Sign-in step: open the provider's official sign-in page in a new tab, then
 * paste the result back — this server is remote, so the browser's redirect
 * cannot reach it directly.
 */
export function SubscriptionSignIn({
  config,
  name,
  existing,
  allowRoleUse,
  acknowledged,
  onConnected,
}: {
  config: SubscriptionSignInConfig;
  name: string;
  existing: ProviderAccount | null;
  allowRoleUse: boolean;
  acknowledged: boolean;
  onConnected: (accountId: number, email: string) => void;
}) {
  const qc = useQueryClient();
  const [started, setStarted] = useState<{ authorize_url: string; redirect_uri: string } | null>(null);
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { brand, provider, Icon } = config;

  const start = useMutation({
    mutationFn: () =>
      api.post<{ authorize_url: string; redirect_uri: string }>(`/admin/api/llm/oauth/${provider}/start`, {
        name,
        account_id: existing?.id,
        allow_role_use: allowRoleUse,
        acknowledged,
      }),
    onSuccess: (r) => {
      setStarted(r);
      setError(null);
      window.open(r.authorize_url, "_blank", "noopener");
    },
    onError: (e) => setError(llmErrorText(e)),
  });

  const complete = useMutation({
    mutationFn: () => api.post<{ account_id: number; email: string }>(`/admin/api/llm/oauth/${provider}/complete`, { callback_url: pasted.trim() }),
    onSuccess: async (r) => {
      notify.success(config.successNotify(r.email));
      await qc.invalidateQueries({ queryKey: ["llm"] });
      onConnected(r.account_id, r.email);
    },
    onError: (e) => setError(llmErrorText(e)),
  });

  const looksRight = config.looksRight(pasted.trim());

  return (
    <Stack gap="md">
      {existing?.oauth && (
        <Group gap="sm" className={classes.oauthStatus} data-bad={existing.oauth.status !== "ok" || undefined}>
          <ThemeIcon radius="xl" color={existing.oauth.status === "ok" ? "teal" : "red"} variant="light">
            <Icon size={16} />
          </ThemeIcon>
          <Box style={{ flex: 1, minWidth: 0 }}>
            <Text fz="sm" fw={650} truncate="end">
              {existing.oauth.email || "（未取得 Email）"}
            </Text>
            <Text fz="xs" c="dimmed">
              由 {existing.oauth.connected_by} 登入
              {existing.oauth.connected_at && (
                <>
                  ・<RelativeTime value={existing.oauth.connected_at} fz="xs" c="dimmed" span />
                </>
              )}
            </Text>
          </Box>
          <Badge color={existing.oauth.status === "ok" ? "teal" : "red"} variant="light">
            {existing.oauth.status === "ok" ? "已連線" : "需重新登入"}
          </Badge>
        </Group>
      )}

      <Box className={classes.signInSteps}>
        <Stack gap="sm">
          <Group gap="sm" wrap="nowrap" align="flex-start">
            <Badge circle size="lg">1</Badge>
            <Box style={{ flex: 1 }}>
              <Text fz="sm" fw={650}>
                開啟 {brand} 登入
              </Text>
              <Text fz="xs" c="dimmed">
                會在新分頁開啟 {brand} 的官方登入頁。請允許相關權限（例如方案額度）。
              </Text>
              <Button
                mt="xs"
                size="sm"
                leftSection={<Icon size={16} />}
                rightSection={<IconExternalLink size={14} />}
                onClick={() => start.mutate()}
                loading={start.isPending}
                disabled={!acknowledged || (!existing && !name.trim())}
              >
                {existing ? `重新登入 ${brand}` : `以 ${brand} 登入`}
              </Button>
              {!acknowledged && (
                <Text fz="xs" c="amber.7" mt={4}>
                  請先在上一步勾選所有確認項目。
                </Text>
              )}
            </Box>
          </Group>

          <Group gap="sm" wrap="nowrap" align="flex-start" opacity={started ? 1 : 0.5}>
            <Badge circle size="lg">2</Badge>
            <Box style={{ flex: 1, minWidth: 0 }}>
              <Text fz="sm" fw={650}>
                貼回登入後的內容
              </Text>
              <Text fz="xs" c="dimmed">
                {config.pasteInstructions}
              </Text>
              <TextInput
                mt="xs"
                leftSection={<IconLink size={14} />}
                placeholder={config.pastePlaceholder}
                value={pasted}
                onChange={(e) => setPasted(e.currentTarget.value)}
                disabled={!started}
                styles={MONO_INPUT}
                error={pasted.trim() && !looksRight ? config.wrongPasteHint : undefined}
              />
              <Button mt="xs" size="sm" variant="light" leftSection={<IconCheck size={16} />} onClick={() => complete.mutate()} loading={complete.isPending} disabled={!started || !looksRight}>
                完成連線
              </Button>
            </Box>
          </Group>
        </Stack>
      </Box>

      {error && (
        <Alert color="red" icon={<IconAlertTriangle size={18} />} title="無法完成連線" withCloseButton onClose={() => setError(null)}>
          <Text fz="sm" style={{ wordBreak: "break-word" }}>
            {error}
          </Text>
        </Alert>
      )}

      <List size="xs" c="dimmed" spacing={2}>
        {config.notes.map((n, i) => (
          <List.Item key={i}>{n}</List.Item>
        ))}
      </List>
    </Stack>
  );
}
