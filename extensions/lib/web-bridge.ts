export interface ExekielxWebUiResponse {
  confirmed?: boolean;
  value?: string;
  cancelled?: boolean;
}

export interface ExekielxWebUiHost {
  requestUi(request: Record<string, unknown>): Promise<ExekielxWebUiResponse | undefined>;
}

declare global {
  var __exekielxHost: ExekielxWebUiHost | undefined;
}

export function hasWebUi(): boolean {
  return typeof globalThis.__exekielxHost?.requestUi === "function";
}

export async function confirmViaWebUi(title: string, message: string): Promise<boolean> {
  if (!globalThis.__exekielxHost) return false;
  const response = await globalThis.__exekielxHost.requestUi({
    method: "confirm",
    title,
    message,
  });
  return response?.confirmed === true || response?.value === "Allow";
}

export async function askViaWebUi(
  question: string,
  options: Array<{ label: string; description?: string }>,
): Promise<{ answer: string; wasCustom: boolean; index?: number } | null> {
  if (!globalThis.__exekielxHost) return null;
  const response = await globalThis.__exekielxHost.requestUi({
    method: "ask",
    title: question,
    options: options.map((option) => option.label),
    freeText: true,
  });
  if (!response || response.cancelled || typeof response.value !== "string") return null;
  const answer = response.value.trim();
  if (!answer) return null;
  const index = options.findIndex((option) => option.label === answer);
  return {
    answer,
    wasCustom: index < 0,
    ...(index >= 0 ? { index: index + 1 } : {}),
  };
}
