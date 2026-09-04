import { createFileRoute, Link } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/todo/about")({
  component: TodoAboutPage,
});

function TodoAboutPage() {
  return (
    <section>
      <h1>このテンプレについて</h1>
      <p>
        ヘッダー・サイドバーは親ルート（
        <code>apps/web/app/routes/_authed/todo/route.tsx</code>）の
        <code>component</code> に置いてある。<code>/todo</code> と{" "}
        <code>/todo/about</code>{" "}
        を行き来してもサイドバー開閉状態が保持されることを確認してみて。
      </p>
      <p>
        一覧は IndexedDB からハイドレートした collection の live query
        だけを読む。ネットワークには触れないので、リロードしても
        オフラインでも同じ速さで描画される。
      </p>
      <p>
        <Link to="/todo">一覧に戻る</Link>
      </p>
    </section>
  );
}
