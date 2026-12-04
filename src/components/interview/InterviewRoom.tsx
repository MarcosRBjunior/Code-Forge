"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ProblemWorkspace, type ProblemSpec } from "@/components/practice/ProblemWorkspace";
import { PROGRESS_EVENT, type ProgressEventDetail } from "@/lib/events";
import {
  decodeConfig,
  LEVELS,
  MINUTES,
  RUBRIC,
  SCORE_LABELS,
  STYLES,
  totalScore,
  type Difficulty,
  type RubricKey,
} from "@/lib/interview";
import { useBounceOnChange } from "@/lib/motion";

interface PoolItem {
  course: string;
  slug: string;
  title: string;
  difficulty: Difficulty;
}
interface Loaded extends PoolItem {
  statementHtml: string;
  statementHtmlNoHints: string;
  problem: ProblemSpec;
}

const DIFF_LABEL: Record<Difficulty, string> = { easy: "Fácil", medium: "Médio", hard: "Difícil" };

function fmt(s: number) {
  const m = Math.floor(Math.abs(s) / 60);
  const r = Math.abs(s) % 60;
  return `${s < 0 ? "-" : ""}${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function Room({ pool }: { pool: PoolItem[] }) {
  const params = useSearchParams();
  const config = useMemo(() => decodeConfig(params.get("c")), [params]);
  const [problems, setProblems] = useState<Loaded[] | null>(null);
  const [index, setIndex] = useState(0);
  const [solved, setSolved] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<"running" | "review" | "saved">("running");
  const [elapsed, setElapsed] = useState(0);
  const [scores, setScores] = useState<Record<RubricKey, number>>(
    () => Object.fromEntries(RUBRIC.map((r) => [r.key, 3])) as Record<RubricKey, number>,
  );
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const id = useRef(crypto.randomUUID());
  /** Início real da entrevista (relógio de parede): o tempo não depende de o setInterval rodar. */
  const startedAt = useRef<number | null>(null);
  // Exagero: a nota final dá um "pulo" a cada ajuste na rubrica
  const scoreRef = useBounceOnChange<HTMLSpanElement>(totalScore(scores));

  // Sorteia os problemas uma vez
  useEffect(() => {
    if (!config) return;
    const picked: PoolItem[] = [];
    for (const d of ["easy", "medium", "hard"] as Difficulty[]) {
      const candidates = pool.filter((p) => p.difficulty === d).sort(() => Math.random() - 0.5);
      picked.push(...candidates.slice(0, config.mix[d]));
    }
    // Sem problemas (URL editada à mão, banco de problemas menor que o pedido) não há entrevista para montar.
    if (picked.length === 0) {
      setLoadFailed(true);
      return;
    }
    let cancelled = false;
    Promise.all(
      picked.map((p) =>
        fetch(`/api/problems/${p.course}/${p.slug}`)
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
          .then((d) => {
            if (!d?.problem) throw new Error("problema sem enunciado");
            return {
              ...p,
              statementHtml: d.statementHtml as string,
              statementHtmlNoHints: d.statementHtmlNoHints as string,
              problem: d.problem as ProblemSpec,
            };
          }),
      ),
    ).then(
      (loaded) => !cancelled && setProblems(loaded),
      () => !cancelled && setLoadFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [config, pool]);

  // O tempo vem do relógio de parede: em aba em segundo plano o navegador espaça o setInterval (até 1×/min),
  // e somar +1 por tique fazia o cronômetro atrasar (docs/maquinas-de-estado.md, B4).
  const tick = () => {
    if (startedAt.current !== null) setElapsed(Math.floor((Date.now() - startedAt.current) / 1000));
  };
  useEffect(() => {
    if (phase !== "running" || !problems) return;
    startedAt.current ??= Date.now();
    const update = () => setElapsed(Math.floor((Date.now() - startedAt.current!) / 1000));
    update();
    const t = setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", update);
    };
  }, [phase, problems]);

  // Problema resolvido (todos os testes passaram) → marca na sessão
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<ProgressEventDetail>).detail;
      if (d.completed) setSolved((s) => new Set(s).add(d.key));
    };
    window.addEventListener(PROGRESS_EVENT, on);
    return () => window.removeEventListener(PROGRESS_EVENT, on);
  }, []);

  if (!config) {
    return (
      <main className="mx-auto max-w-xl px-4 py-16 text-center">
        <p>Configuração inválida.</p>
        <Link href="/interview" className="mt-3 inline-block text-accent-text underline">Voltar</Link>
      </main>
    );
  }
  if (loadFailed) {
    return (
      <main className="mx-auto max-w-xl px-4 py-16 text-center">
        <p role="alert">Não foi possível montar a entrevista. Confira a conexão (ou se a sessão expirou) e tente de novo.</p>
        <Link href="/interview" className="mt-3 inline-block text-accent-text underline">Voltar</Link>
      </main>
    );
  }
  // Doherty: feedback imediato enquanto os enunciados chegam
  if (!problems) return <main className="cf-busy px-4 py-16 text-center text-fg-muted" aria-busy="true">Sorteando problemas…</main>;

  const budget = problems.reduce((s, p) => s + MINUTES[p.difficulty] * 60, 0);
  const remaining = budget - elapsed;
  const current = problems[index];
  const key = (p: PoolItem) => `${p.course}/${p.slug}`;
  const total = totalScore(scores);
  const bar = LEVELS[config.level].bar;

  async function save() {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      await saveRequest();
      setPhase("saved");
    } catch {
      // Mantém o formulário para tentar de novo (o mesmo id: o reenvio não duplica) e avisa.
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  async function saveRequest() {
    const res = await fetch("/api/interviews", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: id.current,
        config,
        problems: problems!.map((p) => ({ key: key(p), title: p.title, difficulty: p.difficulty, solved: solved.has(key(p)) })),
        scores,
        total,
        notes,
        durationS: elapsed,
      }),
    });
    if (!res.ok) throw new Error();
  }

  if (phase !== "running") {
    return (
      <main className="cf-rise-in mx-auto max-w-3xl px-4 py-10">
        <h1 className="text-2xl font-semibold">Avaliação</h1>
        <p className="mt-1 text-sm text-fg-muted">
          Tempo usado: {fmt(elapsed)} de {fmt(budget)} · {solved.size}/{problems.length} problema(s) com todos os testes passando.
          Seja honesto: a nota só serve para você.
        </p>
        <ul className="mt-4 space-y-1 text-sm">
          {problems.map((p) => (
            <li key={key(p)}>
              {solved.has(key(p)) ? "✓" : "✗"}{" "}
              <Link href={`/learn/${p.course}/${p.slug}`} className="underline" target="_blank">{p.title}</Link>{" "}
              <span className="text-fg-subtle">({DIFF_LABEL[p.difficulty]})</span>
            </li>
          ))}
        </ul>

        <div className="mt-6 space-y-3">
          {RUBRIC.map((r) => (
            <fieldset key={r.key} className="rounded-lg border border-line bg-surface-1 p-4" disabled={phase === "saved"}>
              <legend className="sr-only">{r.label}</legend>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium">{r.label} <span className="text-xs text-fg-subtle">peso {r.weight}%</span></p>
                <div className="flex gap-1">
                  {[1, 2, 3, 4].map((v) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={scores[r.key] === v}
                      title={SCORE_LABELS[v]}
                      onClick={() => setScores((s) => ({ ...s, [r.key]: v }))}
                      className="size-10 rounded-md border border-line text-sm hover:bg-surface-2 aria-pressed:border-accent aria-pressed:bg-accent aria-pressed:text-fg-on-accent"
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>
              <p className="mt-1 text-xs text-fg-muted">{r.hint} · <span className="font-medium">{SCORE_LABELS[scores[r.key]]}</span></p>
            </fieldset>
          ))}
        </div>

        <label className="mt-4 block text-sm font-medium" htmlFor="notes">O que melhorar na próxima</label>
        <textarea id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} disabled={phase === "saved"}
          className="mt-1 w-full rounded-md border border-line-input bg-surface-1 px-3 py-2 text-sm" />

        <div className="mt-6 flex flex-wrap items-center gap-4 rounded-xl border border-line bg-surface-2 p-5">
          <div>
            <p className="text-xs uppercase tracking-wide text-fg-subtle">Nota</p>
            <p className={`text-4xl font-semibold tabular-nums ${total >= bar ? "text-success" : "text-danger"}`}><span ref={scoreRef} className="inline-block">{total}</span><span className="text-lg text-fg-subtle">/100</span></p>
          </div>
          <p className="flex-1 text-sm text-fg-muted">
            {total >= bar ? "Acima" : "Abaixo"} da linha de aprovação para {LEVELS[config.level].label} ({bar}/100).
          </p>
          {phase === "saved" ? (
            <Link href="/interview" className="cf-press cf-jelly inline-flex min-h-10 items-center gap-1 rounded-md border border-line px-4 py-2 text-sm hover:bg-surface-1">
              Salvo ✓ · Nova entrevista <span aria-hidden className="cf-nudge">→</span>
            </Link>
          ) : (
            <button
              type="button"
              onClick={save}
              disabled={saving}
              aria-busy={saving}
              className={`min-h-10 rounded-md bg-accent px-4 py-2 font-medium text-fg-on-accent hover:bg-accent-hover disabled:opacity-70 ${saving ? "cf-busy" : ""}`}
            >
              {saving ? "Salvando…" : "Salvar no histórico"}
            </button>
          )}
        </div>
        {saveFailed && (
          <p role="alert" className="cf-shake mt-3 text-sm text-danger">Não foi possível salvar. Confira a conexão e tente de novo.</p>
        )}
      </main>
    );
  }

  return (
    <main className="px-4 pb-16 pt-4 lg:px-8">
      <div className="sticky top-header z-30 -mx-4 mb-4 flex flex-wrap items-center gap-3 border-b border-line bg-bg/95 px-4 py-2 backdrop-blur lg:-mx-8 lg:px-8">
        <span className={`font-mono text-lg font-semibold tabular-nums ${remaining < 0 ? "text-danger" : remaining < 300 ? "text-warning" : ""}`} aria-live="off">
          ⏱ {fmt(remaining)}
        </span>
        <span className="text-xs text-fg-subtle">{STYLES[config.style].label} · {LEVELS[config.level].label}{config.noRun ? " · sem executar" : ""}</span>
        <nav className="ml-auto flex gap-1" aria-label="Problemas da entrevista">
          {problems.map((p, i) => (
            <button key={key(p)} type="button" aria-current={i === index ? "step" : undefined} onClick={() => setIndex(i)}
              className="min-h-9 rounded-md border border-line px-3 py-1 text-sm hover:bg-surface-2 aria-[current=step]:border-accent aria-[current=step]:bg-accent-soft">
              {/* Exagero: o ✓ entra com "pulo" no momento em que o problema é resolvido */}
              {solved.has(key(p)) && <span className="cf-bounce mr-1 inline-block text-success">✓</span>}
              {i + 1}. {DIFF_LABEL[p.difficulty]}
            </button>
          ))}
        </nav>
        <button type="button" onClick={() => {
            if (!confirm("Encerrar a entrevista e ir para a avaliação?")) return;
            tick(); // fecha o tempo no instante do clique, não no último tique
            setPhase("review");
          }}
          className="min-h-9 rounded-md bg-danger px-3 py-1.5 text-sm font-medium text-fg-on-accent">
          Encerrar
        </button>
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {/* Staging: trocar de problema faz o enunciado e o editor entrarem de novo em cena */}
        <section key={key(current)} aria-label="Enunciado" className="cf-fade-in rounded-xl border border-line bg-surface-1 p-5">
          <h1 className="text-xl font-semibold">{current.title}</h1>
          <p className="mt-1 text-xs text-fg-subtle">{DIFF_LABEL[current.difficulty]} · {MINUTES[current.difficulty]} min sugeridos</p>
          {/* HTML gerado no servidor a partir do Markdown do próprio repositório */}
          <div
            className="cf-prose mt-4 text-[0.95rem]"
            dangerouslySetInnerHTML={{ __html: config.style === "coaching" ? current.statementHtml : current.statementHtmlNoHints }}
          />
          {config.style !== "coaching" && <p className="mt-4 text-xs text-fg-subtle">Dicas ocultas neste modo de entrevistador.</p>}
        </section>
        <div key={key(current)} className="cf-fade-in">
          <ProblemWorkspace chapterKey={key(current)} problem={current.problem} allowRun={!config.noRun} />
        </div>
      </div>
    </main>
  );
}

export function InterviewRoom({ pool }: { pool: PoolItem[] }) {
  return (
    <Suspense fallback={<main className="px-4 py-16 text-center text-fg-muted">Carregando…</main>}>
      <Room pool={pool} />
    </Suspense>
  );
}
