import { useCommands } from "@/commands/context";
import { useAppUpdate, useAppUpdateState } from "@/pwa/context";

const NO_COMMANDS: never[] = [];

/**
 * The service worker is registered with `registerType: "prompt"`: a new
 * build waits until the user opts in, so a session is never reloaded
 * under their hands. The prompt is also a palette command while it is
 * relevant.
 */
export function UpdatePrompt() {
  const update = useAppUpdate();
  const { needRefresh, offlineReady } = useAppUpdateState();

  useCommands(
    needRefresh
      ? [
          {
            id: "app.update",
            label: "新しいバージョンに更新",
            group: "アプリ",
            run: () => void update.apply(),
          },
        ]
      : NO_COMMANDS,
  );

  if (needRefresh) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-neutral-200 border-b px-3 py-2 text-sm motion-safe:animate-pop-in"
      >
        <span>新しいバージョンがあります。</span>
        <button type="button" onClick={() => void update.apply()}>
          更新して再読み込み
        </button>
      </div>
    );
  }
  if (offlineReady) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-neutral-200 border-b px-3 py-2 text-neutral-500 text-sm motion-safe:animate-pop-in"
      >
        <span>オフラインでも使えるようになりました。</span>
        <button type="button" onClick={update.dismissOfflineReady}>
          閉じる
        </button>
      </div>
    );
  }
  return null;
}
