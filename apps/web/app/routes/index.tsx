import { createFileRoute, Link } from "@tanstack/react-router";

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
        <Link to="/todo">Todo を試す →</Link>
      </p>
    </main>
  );
}
