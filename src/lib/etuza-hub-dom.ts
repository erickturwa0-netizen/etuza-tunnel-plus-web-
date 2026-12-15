export type HubDomAction =
  | "focus_telegram_post_url"
  | "focus_telegram_post_title"
  | "scroll_telegram_import"
  | "scroll_catalog";

const ROOT = "[data-etuza-hub-admin]";

export function getHubDomSnapshot(): string {
  const root = document.querySelector<HTMLElement>(ROOT);
  if (!root) return "ETUZA HUB Admin DOM haijapatikana.";
  const headings = Array.from(root.querySelectorAll("h1,h2,h3"))
    .slice(0, 35)
    .map((node) => node.textContent?.trim())
    .filter(Boolean);
  const controls = Array.from(root.querySelectorAll("button,input,select,textarea"))
    .slice(0, 60)
    .map((node) => {
      const el = node as HTMLInputElement;
      const label = el.labels?.[0]?.textContent?.trim();
      return {
        tag: node.tagName.toLowerCase(),
        type: el.type || undefined,
        label: label || undefined,
        placeholder: el.placeholder || undefined,
        text: node.tagName === "BUTTON" ? node.textContent?.trim().slice(0, 80) : undefined,
        domAction: el.dataset.etuzaDom || undefined,
      };
    });
  const titles = Array.from(root.querySelectorAll(".hub-content-card h3"))
    .slice(0, 30)
    .map((node) => node.textContent?.trim())
    .filter(Boolean);
  return JSON.stringify({ headings, controls, catalogTitles: titles }, null, 2).slice(0, 9000);
}

export function executeHubDomAction(action: HubDomAction): boolean {
  const root = document.querySelector<HTMLElement>(ROOT);
  if (!root) return false;
  const targets: Record<HubDomAction, string> = {
    focus_telegram_post_url: '[data-etuza-dom="telegram-post-url"]',
    focus_telegram_post_title: '[data-etuza-dom="telegram-post-title"]',
    scroll_telegram_import: '[data-etuza-dom="telegram-import"]',
    scroll_catalog: '[data-etuza-dom="catalog"]',
  };
  const target = root.querySelector<HTMLElement>(targets[action]);
  if (!target) return false;
  if (action.startsWith("focus_")) {
    (target as HTMLInputElement).focus();
    target.scrollIntoView({ behavior: "smooth", block: "center" });
  } else {
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  return true;
}
