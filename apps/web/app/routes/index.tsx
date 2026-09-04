import { createFileRoute, Link } from "@tanstack/react-router";
import { Kbd } from "@/components/ui/Kbd";

export const Route = createFileRoute("/")({
  component: LandingPage,
});

function LandingPage() {
  return (
    <main>
      <h1>spa-template</h1>
      <p>
        IndexedDB を正本に置くローカルファースト SPA + DDD
        のリファレンステンプレート。
      </p>
      <p>
        <Link to="/todo">Todo を試す →</Link> <Kbd chord="g t" />
      </p>
      <p>
        <Kbd chord="mod+k" /> でコマンドパレットが開く。
      </p>
    </main>
  );
}
