# Máquinas de estado do CodeForge

Inventário das máquinas de estado do app — as explícitas (um campo `status`/`phase`) e as implícitas (o estado
está espalhado em linhas do banco, colunas anuláveis, refs e timers) — com estados, invariantes e tabelas de
transição. Depois, os estados e transições inválidos que o código **consegue alcançar** (com evidência, inclusive
por novas tentativas e concorrência), os bugs corrigidos, os riscos conhecidos que ficaram e o agrupamento em issues.

Mantenha este arquivo junto com o código: mudou uma transição, um guarda ou uma invariante, atualize a tabela.
Os testes citados (`B1`…`B5` no nome) são a prova executável de cada invariante corrigida.

- Base analisada: `origin/main` em `7c8ffca` (28/11/2026); análise em 04/12/2026. Correções: branch `fix/maquinas-de-estado`.
- Modelo de concorrência: Postgres (Azure) em READ COMMITTED, pool de 5 conexões por réplica, 0–1 réplica; cada
  requisição usa conexões independentes. PGlite (dev e testes) tem uma conexão só: os testes reproduzem cada
  corrida intercalando a operação concorrente no ponto exato do fluxo (proxy de `db` ou subclasse do service).

## Sumário

| # | Máquina | Tipo | Onde |
|---|---|---|---|
| M1 | Credencial (senha) da conta | implícita (`users.password_hash`) | `src/server/auth/*-service.ts` |
| M2 | Sessão | implícita (linha em `sessions`) | `session-service.ts`, `current-user.ts`, `middleware.ts` |
| M3 | Cadastro com confirmação | implícita (`pending_registrations` → `users`) | `registration-service.ts` |
| M4 | Link de redefinição de senha | implícita (`password_reset_tokens.used_at`) | `password-reset-service.ts` |
| M5 | Janela de rate limit | implícita (`rate_limits`) | `rate-limit.ts`, `maintenance.ts` |
| M6 | Progresso do capítulo | implícita (`chapter_progress`) | `study/progress.ts`, `ChapterReader.tsx`, `ProblemWorkspace.tsx` |
| M7 | Cartão de revisão (SRS) | implícita (`review_cards`) | `study/reviews.ts`, `lib/srs.ts` |
| M8 | Destaque e nota (UI otimista) | implícita (cliente + `highlights`/`notes`) | `ChapterReader.tsx`, `study/annotations.ts` |
| M9 | Sessão de revisão (tela) | explícita-ish (`queue`, `revealed`, `busy`, `error`) | `ReviewSession.tsx` |
| M10 | Entrevista simulada | explícita (`phase`) | `InterviewRoom.tsx`, `api/interviews` |
| M11 | Executor de código (worker) | implícita (`worker`, `ready`) | `practice/runner.ts`, `ProblemWorkspace.tsx` |
| M12 | Leitura em voz alta | explícita (`SpeechStatus`) | `reader/useSpeech.ts` |
| M13 | Páginas de link por e-mail | explícita (`Phase`) | `app/verify-email`, `app/reset-password` |
| M14 | Singletons de processo | implícita (promessa em `globalThis`) | `db/index.ts`, `auth/container.ts` |

Bugs confirmados e corrigidos (detalhes na seção [Bugs](#bugs-confirmados)):

| Bug | Impacto | Máquina | Issue |
|---|---|---|---|
| B1 — sessão aberta com a senha antiga sobrevive à redefinição | **alto** (segurança) | M1 × M2 | I-1 |
| B2 — troca de senha/exclusão com a senha antiga sobrescreve uma redefinição concluída | **alto** (segurança) | M1 | I-1 |
| B3 — resposta de revisão aplicada duas vezes (reenvio, outra aba, cartão suspenso) | médio (dados) | M7 × M9 | I-2 |
| B4 — cronômetro da entrevista atrasa em segundo plano; sala trava/quebra; > 4 h não salva; `total` livre | médio (UX/dados) | M10 | I-3 |
| B5 — cliques "concluído"/"favorito" gravados fora de ordem | baixo-médio (dados) | M6 | I-4 |

---

## M1 — Credencial (senha) da conta

Estado: o valor de `users.password_hash` (cada valor é uma "versão" da senha). Não há coluna de versão: o próprio
hash argon2id (salt aleatório) é único a cada gravação e serve de versão para compare-and-set.

| De | Evento | Guarda | Para | Efeitos na mesma transação |
|---|---|---|---|---|
| — | `verifyEmail` | link válido, e-mail sem conta | H₀ (hash do pedido) | apaga pedidos do e-mail; abre sessão |
| Hₙ | `changePassword` | senha atual confere **e o hash ainda é Hₙ** (CAS) | Hₙ₊₁ | revoga as outras sessões; apaga links de redefinição |
| Hₙ | `resetPassword` | token válido, não usado, não vencido (consumo atômico) | Hₙ₊₁ | marca o token usado; revoga **todas** as sessões |
| Hₙ | `deleteAccount` | senha confere **e o hash ainda é Hₙ** (`FOR UPDATE`) | (conta apagada) | apaga estudo, sessões, links, pedidos, limites |

Invariantes:

- **I1.1** Depois de uma troca para Hₙ₊₁ concluir, não existe sessão aberta por quem provou conhecer só Hₙ
  (exceto a sessão de quem fez a troca, em `changePassword`).
- **I1.2** Uma operação que conferiu a senha Hₙ só tem efeito se o hash ainda for Hₙ no instante da escrita
  (sem *lost update* sobre uma redefinição).
- **I1.3** `users.email` normalizado (CHECK no banco) e único.

## M2 — Sessão

Estado por linha de `sessions` (só o SHA-256 do token fica no banco).

```
(nenhuma) --login/verifyEmail--> Ativa --validate, resta < 50%--> Ativa (renovada, expires_at += 7 d)
Ativa --logout/revoke--> (apagada)
Ativa --troca de senha (outra sessão) / redefinição / exclusão--> (apagada)
Ativa --now >= expires_at--> Expirada (validate recusa) --limpeza horária--> (apagada)
```

| De | Evento | Guarda | Para |
|---|---|---|---|
| — | `SessionService.create(userId, hash)` | `SELECT … FOR SHARE` acha o usuário **com aquele hash** | Ativa |
| — | idem | hash mudou ou conta sumiu | (nada; login → 401) |
| Ativa | `validate` | token bem formado, `expires_at > now` | Ativa (+ renovação/touch a cada 5 min) |
| Ativa | `revoke` / `revokeAllForUser` / `revokeOthersForUser` / exclusão | — | apagada |
| Expirada | `purgeExpired` (na subida e a cada 1 h) | `expires_at < now` | apagada |

Invariantes: **I2.1** sessão válida ⇒ usuário existe (JOIN + FK cascade); **I2.2** = I1.1; **I2.3** o
middleware é só otimista (cookie existe); a decisão real é `authorize()`/`requireAuth()` em cada rota.

Linearização aceita: uma requisição que passou em `validate` pouco antes de um logout termina normalmente
(o `UPDATE` de renovação afeta 0 linhas). Não é bug: a próxima requisição já é recusada.

## M3 — Cadastro com confirmação

```
(nada) --register (sempre 202)--> [defer] e-mail tem conta? --sim--> aviso ao dono (nenhum estado novo)
                                                        --não--> Pendente(token, 24 h)
Pendente --verifyEmail (DELETE … RETURNING)--> conta criada + sessão; demais pedidos do e-mail apagados
Pendente --24 h--> Vencido --próximo register / limpeza--> apagado
```

Invariantes: **I3.1** a conta nasce com a senha do pedido cujo link foi aberto; **I3.2** um link vale uma vez
(consumo por `DELETE … RETURNING`); **I3.3** a resposta não revela se o e-mail tem conta.

## M4 — Link de redefinição de senha

| De | Evento | Guarda | Para |
|---|---|---|---|
| — | `requestReset` [defer] | usuário existe | Emitido (30 min); apaga os anteriores do usuário |
| Emitido | `resetPassword` | `used_at IS NULL AND expires_at > now` (UPDATE atômico) | Usado |
| Emitido | `changePassword` | — | apagado |
| Emitido/Usado | limpeza | `expires_at < now` | apagado |

Invariante pretendida: **I4.1** no máximo um link utilizável por usuário. Ver risco R1 (duas emissões
concorrentes podem deixar dois).

## M5 — Janela de rate limit

Linha por chave (`regra:sujeito`), janela fixa. Um `INSERT … ON CONFLICT DO UPDATE` atômico decide entre
"recomeça em 1" e "+1" — sem corrida entre réplicas. `enforceRateLimits` consome todas as regras antes de
decidir (cada tentativa conta em todas). Retenção de 24 h (limpeza horária). Sem estados inválidos alcançáveis.

## M6 — Progresso do capítulo

Estado: `(percent_read, completed, completed_at, last_block_id)` em `chapter_progress`.

| De | Evento (PUT /api/progress) | Para |
|---|---|---|
| — / Lendo(p) | `{percentRead: q}` (timer 5 s, `pagehide` via sendBeacon) | Lendo(max(p, q)) — nunca diminui |
| qualquer | `{completed: true}` (botão do leitor, todos os testes passando) | Concluído(100, `completed_at` = 1ª conclusão) |
| Concluído | `{completed: false}` (botão do leitor) | Não concluído (`completed_at` null, percent mantido) |

Invariantes: **I6.1** `completed ⇒ percent_read = 100 ∧ completed_at ≠ null`; **I6.2** `¬completed ⇒
completed_at = null`; **I6.3** `percent_read` monótono; **I6.4** o estado gravado é o do **último** clique
(corrigido em B5). Efeito colateral importante: `completed` de um problema é a fonte do cartão SRS (M7).

## M7 — Cartão de revisão (SRS)

Estado: `(ease, interval_days, reps, lapses, due, last_reviewed, first_reviewed, suspended)`. Cartões são
**derivados**: `syncCards` (a cada GET /api/reviews) cria um cartão por problema concluído e por destaque, e
apaga os órfãos.

```
            sync (fonte nova)                 answer(r≥2)                     answer(r≥2)
(nenhum) ──────────────────► Novo ──────────────────────────► Aprendido ──────────────────► Aprendido
           due = dia+1        │ last_reviewed = null           ▲  │ answer(1): reps=0,
                              │ answer(1)                      │  │ lapses+1, due=hoje
                              ▼                                │  ▼
                         Reaprender (due = hoje) ──answer─────┘ Reaprender
qualquer ──suspend(true)──► Suspenso ──suspend(false)──► estado anterior
qualquer ──sync: fonte sumiu (destaque apagado, capítulo desmarcado/indisponível)──► (apagado, histórico perdido)
```

| De | Evento | Guarda (desde B3) | Para |
|---|---|---|---|
| Na fila | `answerCard(rating, expected)` | `¬suspended ∧ due ≤ hoje ∧ (reps, lapses) = expected` (CAS no UPDATE) | `schedule(estado, rating)`, `due = hoje + intervalo` |
| Fora da fila ou versão velha | `answerCard` | — | **409 CONFLICT**, nada muda |
| qualquer | `suspendCard(b)` | cartão do usuário | `suspended = b` (idempotente) |

Invariantes: **I7.1** `(reps, lapses)` muda a cada resposta e nunca se repete (errar: `reps=0, lapses+1`; acertar:
`reps+1`) — é a versão do cartão; **I7.2** cada resposta do usuário avança o agendamento **exatamente uma vez**;
**I7.3** só cartões na fila (não suspensos, vencidos) recebem resposta; **I7.4** `ease ≥ 1.3`,
`interval_days ∈ [0, 365]` (CHECK + `schedule`); **I7.5** no máximo `NEW_PER_DAY` cartões novos por dia.

## M8 — Destaque e nota (UI otimista)

```
seleção → Otimista (pintado, id = UUID do cliente) --POST 201--> Confirmado
                                                   --POST falhou--> Desfeito (despintado + aviso)
Confirmado --DELETE--> Removido (despinta antes; notas ligadas ficam com highlight_id = null no banco)
```

Reenvio é idempotente pelo id (mesmo dono devolve a linha; id de outro usuário → 409). Ver riscos R3 e R4.

## M9 — Sessão de revisão (tela)

| Estado | Condição | Saídas |
|---|---|---|
| Carregando | `queue = null ∧ ¬error` | Erro, Vazia, Pergunta |
| Erro | `error` | (terminal: recarregar) |
| Vazia/Concluída | `queue = []` | — |
| Pergunta | `queue[0] ∧ ¬revealed` | Espaço/Enter/clique → Resposta; suspender → próxima |
| Resposta | `revealed ∧ ¬busy` | nota 1–4 → Enviando |
| Enviando | `busy` (e `inFlight` síncrono) | 2xx → próxima (errar: o cartão volta ao fim com `schedule(state, 1)`); 409 → próxima sem contar; outro erro → Erro |

Invariantes: **I9.1** no máximo uma resposta em voo (guarda síncrona `inFlight`, não só o `busy` do closure);
**I9.2** a fila é atualizada **pelo id** do cartão respondido, não pela cabeça (a fila pode ter mudado);
**I9.3** o estado local do cartão reenfileirado é igual ao do servidor (mesma função `schedule`).

## M10 — Entrevista simulada

```
Config inválida (URL)                     (terminal)
Sorteando ──todos os enunciados ok──► Em andamento ──Encerrar──► Avaliação ──POST 201──► Salva
    │                                                               │  ▲
    └──falha de rede/sessão, 0 problemas──► Falha ao montar          └──POST falhou: aviso, tenta de novo (mesmo id)
```

| Estado | Invariantes |
|---|---|
| Em andamento | **I10.1** `elapsed = agora − início` (relógio de parede, não contagem de tiques) |
| Avaliação | **I10.2** `elapsed` congelado no instante do "Encerrar" |
| Salva | **I10.3** gravada uma vez (id gerado no cliente, `ON CONFLICT DO NOTHING`); **I10.4** `total = totalScore(scores)`; **I10.5** `duration_s ≤ 4 h` |

Estado só em memória: recarregar a página sorteia outros problemas e zera o tempo (R6).

## M11 — Executor de código (worker do navegador)

Singleton por linguagem (módulo): `sem worker → carregando (ready pendente, timeout) → pronto → executando →
pronto`; timeout de execução ou `onerror` → `reset()` (termina o worker; o próximo `run` recria). `run()` nunca
rejeita (todo caminho devolve um `RunOutcome`), então `runningRef` sempre volta a `false`. Remoto (Java, C++,
C#, Go): sem estado no cliente; `/api/run` limitado a 30/15 min por usuário. Nenhum estado inválido encontrado.

## M12 — Leitura em voz alta

`unsupported` (terminal) | `idle ⇄ playing ⇄ paused`. Um contador `session` invalida os callbacks
(`onend`/`onerror`/`onboundary`) de falas canceladas; pausar = cancelar e lembrar o bloco (Android não tem
`pause()`); erro de voz tenta a voz padrão e depois pula o bloco. Nenhum estado inválido encontrado.

## M13 — Páginas de link por e-mail

- `verify-email`: `loading → (2xx) redireciona | invalid | error`. O token sai do fragmento antes do POST e
  `started` impede o segundo POST do StrictMode. Resposta perdida depois do commit → "error"; reabrir o link →
  "invalid… se já confirmou, é só entrar" (aceitável).
- `reset-password`: `loading → missing | form → done | missing (token ruim)`. `loading` impede envio duplo.

## M14 — Singletons de processo

`getDb()`/`getAuth()` guardam a **promessa** em `globalThis` (`??=`): chamadas simultâneas compartilham a mesma
conexão/migração; em falha a promessa é descartada e a próxima chamada tenta de novo. Sem estado inválido.
Atenção operacional (fora do app): `scripts/backup-db.ts` chama `getDb()`, que **aplica migrações**.

---

## Bugs confirmados

### B1 — Sessão aberta com a senha antiga sobrevive à redefinição (alto)

**Evidência (antes):** `auth-service.ts` lia o usuário, rodava o argon2 (dezenas a centenas de ms) e só então
gravava a sessão com um `INSERT` simples (`session-service.ts:31-37` em `7c8ffca`). A redefinição
(`password-reset-service.ts:91-107`) troca o hash e apaga as sessões numa transação.

**Cenário:** quem tem a senha antiga (o motivo típico de uma redefinição) dispara um login; o dono conclui a
redefinição enquanto o argon2 do login roda. Ordem: login lê Hₙ e confere → redefinição grava Hₙ₊₁, apaga as
sessões e faz commit → login grava a sessão nova. A sessão nasce depois da revogação e vale por 7 dias
(renováveis). O mesmo vale para a troca de senha (`revokeOthersForUser`) e, com a conta apagada no meio, o
login estourava com erro de FK (500).

**Correção:** `SessionService.create(userId, passwordHash, db?)` grava só se o usuário ainda tiver aquele hash,
com `SELECT … FOR SHARE` na mesma transação (o `FOR SHARE` conflita com o `UPDATE` da troca: se ela está em
andamento, o login espera e relê o hash novo; se o login veio antes, a troca espera e o `DELETE` dela já vê a
sessão nova). Hash mudou ou conta sumiu → `null` → 401 "Credenciais inválidas".

**Testes:** `test:auth` › conta › "B1: login que conferiu a senha antiga…" e "B1: login concorrente com a
exclusão da conta → 401". Ambos falham no código antigo.

### B2 — Troca de senha / exclusão com a senha antiga sobrescreve uma redefinição (alto)

**Evidência (antes):** `account-service.ts:65-73` conferia a senha atual e depois fazia
`UPDATE users SET password_hash = … WHERE id = …` sem condição sobre o hash lido; `deleteAccount` (`:96-108`)
idem.

**Cenário:** sessão roubada + senha antiga. O dono redefine a senha (todas as sessões caem) enquanto o atacante
manda "trocar senha": o argon2 confere a senha antiga, a redefinição termina, e o `UPDATE` do atacante grava a
senha dele por cima da do dono (*lost update*). O dono acha que recuperou a conta; o atacante entra com a senha
nova dele. Variante: "excluir conta" com a senha antiga depois de o dono já tê-la trocado.

**Correção:** compare-and-set — `UPDATE … WHERE id = ? AND password_hash = <hash conferido>`; 0 linhas → 400
`WRONG_PASSWORD` e nada muda. Na exclusão, `SELECT … FOR UPDATE` com a mesma condição abre a transação (lança
antes de apagar qualquer coisa).

**Testes:** `test:auth` › conta › "B2: troca de senha que conferiu a senha antiga não sobrescreve…" e "B2:
exclusão com a senha antiga não apaga a conta…". Ambos falham no código antigo.

### B3 — Resposta de revisão aplicada duas vezes (médio)

**Evidência (antes):** `reviews.ts:160-173` lia o cartão, calculava `schedule()` e gravava sem condição; não
olhava `suspended` nem `due`. No cliente, `ReviewSession.tsx:48-74` protegia o envio só com `busy` do closure e,
no sucesso, removia a **cabeça** da fila.

**Cenários alcançáveis:**
1. *Nova tentativa:* resposta perdida (rede móvel, timeout de proxy) e o usuário responde de novo, ou duas
   teclas antes do re-render. "Bom" num cartão novo: intervalo 1 → reaplicado vira 6 dias.
2. *Duas abas:* a fila foi carregada em duas abas (o link do problema abre outra aba; recarregar a revisão
   também). O cartão respondido numa aba continua na outra com a versão velha; a segunda resposta avança de novo.
3. *Suspenso:* cartão suspenso numa aba ainda aceitava resposta na outra.
4. *Errar reenviado:* soma dois lapsos e derruba o `ease` duas vezes.

**Correção:** o cliente manda a versão que viu (`expected: {reps, lapses}`, ver I7.1); o servidor só aceita
cartão na fila e na versão esperada, com CAS no `UPDATE` (pega também a corrida entre o `SELECT` e o `UPDATE`).
Caso contrário → 409 e nada muda. O cliente trata 409 como "já resolvido" (segue sem contar), atualiza a fila
pelo id e tem guarda síncrona `inFlight`. `expected` é obrigatório: uma aba aberta antes do deploy recebe 422 e
mostra "Recarregue a página" — o comportamento certo.

**Testes:** `test:study` › revisão espaçada › quatro testes "B3: …" (reenvio, aba antiga, errar reenviado,
suspenso/não vencido). Todos falham no código antigo.

### B4 — Entrevista: cronômetro, montagem, gravação e total (médio)

**Evidência (antes) em `InterviewRoom.tsx` e `api/interviews/route.ts`:**
1. *Cronômetro:* `setInterval(() => setElapsed(e => e + 1), 1000)`. Em aba em segundo plano o Chrome espaça
   timers (até 1×/min depois de 5 min oculta): consultar algo em outra aba fazia o relógio da entrevista atrasar
   e o "tempo usado" gravado ficar menor que o real.
2. *Montagem:* `fetch(...).then(r => r.json())` sem olhar `r.ok` nem `.catch`. Sessão expirada (401) ou falha
   de rede → `d.problem` indefinido → a página quebrava no `ProblemWorkspace`; rejeição → "Sorteando
   problemas…" para sempre. `?c=standard.mid.0.000` (URL editada) → `problems = []` → `current` indefinido →
   TypeError.
3. *Gravação:* o schema exigia `durationS ≤ 4 h` e o `catch` engolia o erro: quem deixou a entrevista aberta
   mais de 4 h não conseguia salvar e não via mensagem.
4. *Invariante I10.4:* `total` vinha do cliente sem conferência com `scores`.

**Correção:** tempo = `Date.now() − início` (atualizado a cada segundo e no `visibilitychange`, fechado no
clique de "Encerrar"); montagem com `r.ok`, verificação do corpo, cancelamento e estado "Falha ao montar"
(também para 0 problemas); aviso visível quando salvar falha (reenvio com o mesmo id não duplica); contrato
`SaveInterviewInput` em `src/contracts/api.ts` que **deriva** `total` de `scores` e corta `durationS` em 4 h em
vez de recusar.

**Testes:** `test:study` › entrevistas simuladas › "B4: o total gravado sai sempre dos scores…" e "B4:
entrevista mais longa que 4 h ainda salva…". Os itens 1 e 2 são de componente (não há ambiente de teste de
React no projeto); foram verificados por leitura e `tsc`/build.

### B5 — Cliques de "concluído"/"favorito" gravados fora de ordem (baixo-médio)

**Evidência (antes):** `ChapterReader.tsx` `toggleComplete`/`toggleStar` disparavam um `fetch` por clique, sem
ordem entre eles; o `ProblemWorkspace` dispara outro PUT `completed: true` quando todos os testes passam.

**Cenário:** marcar e desmarcar em seguida (ou desmarcar enquanto o PUT automático do teste aprovado está em
voo). São requisições independentes — conexões distintas no pool, sem garantia de ordem —, então o banco pode
ficar com o penúltimo clique enquanto a tela mostra o último (viola I6.4). Como `completed` alimenta o SRS, a
divergência cria ou apaga cartões que o usuário não esperava.

**Correção:** `enqueueWrite(chave, job)` (`src/lib/serial.ts`) põe em série as escritas de mesma chave
(`progress:<capítulo>`, `star:<capítulo>`), inclusive entre o leitor e o editor; chaves diferentes seguem em
paralelo; erro não trava a fila.

**Testes:** `test:study` › cliente: escritas em série por chave › dois testes "B5: …". O uso nos componentes não
tem teste automatizado (mesmo motivo do B4).

---

## Riscos conhecidos (não corrigidos)

Alcançáveis, mas de impacto baixo ou que pedem decisão de produto. Cada um com o porquê de ter ficado.

| # | Máquina | Estado/transição inválido | Como se alcança | Impacto | Por que ficou |
|---|---|---|---|---|---|
| R1 | M4 | dois links de redefinição válidos (viola I4.1) | dois "esqueci a senha" simultâneos: cada transação apaga os antigos *já commitados* e insere o seu | baixo: os dois links vão para a mesma caixa e vencem em 30 min | correção é um `SELECT … FOR UPDATE` no usuário; não dá para provar no PGlite (uma conexão) |
| R2 | M3 | 500 em vez de 400 | abrir ao mesmo tempo dois links de cadastro **diferentes** do mesmo e-mail: o `DELETE … WHERE email` de um e o `INSERT users` do outro se travam (deadlock; o Postgres aborta um) | baixo: uma conta é criada; o outro vê erro genérico | raríssimo; tratar `40P01` como link inválido se aparecer em log |
| R3 | M8 | destaque "zumbi" | criar e apagar em < 1 RTT: o DELETE pode chegar antes do POST | baixo: volta ao recarregar, pode apagar de novo | dá para resolver com `enqueueWrite` por id quando houver relato |
| R4 | M8 | nota exibida ligada a destaque apagado | apagar um destaque com nota: o banco põe `highlight_id = null`, o estado local mantém o id | cosmético até recarregar | — |
| R5 | M6/M7 | histórico SRS apagado por uma ação reversível | desmarcar "Concluído" num problema → `syncCards` apaga o cartão órfão; remarcar cria um cartão **novo**. Idem renomear o slug de um capítulo (o cartão e o progresso ficam órfãos) | médio para quem desmarca sem querer | decisão de produto (manter cartão "dormente"? migrar chaves ao renomear slug?) |
| R6 | M10 | entrevista perdida | recarregar a sala sorteia outros problemas e zera o tempo; nada é persistido antes de "Salvar" | médio para quem recarrega | persistir rascunho da sala é funcionalidade nova |
| R7 | M6 | progresso perdido | o flush periódico zera `dirty` antes do PUT; se o PUT falhar, só volta a enviar quando a leitura avançar | baixo (`pagehide` reenvia por beacon) | — |
| R8 | M2 | sessões órfãs no banco | logar (ou confirmar e-mail) já logado: o cookie é trocado e a sessão anterior fica até expirar | baixo (token não está mais com ninguém; limpeza apaga em 7 d) | revogar a anterior pede ler o cookie no login |
| R9 | ProblemWorkspace | rascunho sobrescrito | a carga dos rascunhos (`/api/state`) chegando depois de o usuário já ter digitado | baixo (Monaco costuma carregar depois) | — |

---

## Issues

Agrupamento das correções (prontas para virar issues; o repositório é público, então I-1 só deve ser publicada
com detalhes depois do deploy).

### I-1 — Credenciais e sessões não são atômicas (B1, B2) — prioridade alta

Toda operação que confere a senha passa a ter efeito só se a senha ainda for a conferida: sessão nova com
`SELECT … FOR SHARE` + hash (B1); troca de senha e exclusão com compare-and-set no hash (B2).
Arquivos: `session-service.ts`, `auth-service.ts`, `registration-service.ts`, `account-service.ts`.
Testes: 4 em `test:auth` (prefixo B1/B2). Pendência relacionada: R1.

### I-2 — Revisão espaçada não é idempotente (B3) — prioridade média

Versão `(reps, lapses)` como pré-condição do `answerCard`, CAS no `UPDATE`, 409 para reenvio/aba velha/cartão
fora da fila; cliente envia a versão, trata 409, fila por id e guarda síncrona.
Arquivos: `study/reviews.ts`, `api/reviews/answer/route.ts`, `review/ReviewSession.tsx`. Testes: 4 em
`test:study`. **Contrato:** `POST /api/reviews/answer` passa a exigir `expected`.

### I-3 — Entrevista simulada: tempo, montagem e gravação (B4) — prioridade média

Relógio de parede, estado de falha na montagem (rede, 401, 0 problemas), aviso de falha ao salvar, `total`
derivado no servidor e duração cortada em 4 h. Arquivos: `interview/InterviewRoom.tsx`,
`api/interviews/route.ts`, `contracts/api.ts`. Testes: 2 em `test:study`. Pendência relacionada: R6.

### I-4 — Escritas de alternância fora de ordem (B5) — prioridade baixa

`src/lib/serial.ts` (`enqueueWrite`) aplicado a concluir/favoritar no leitor e à conclusão automática do editor.
Testes: 2 em `test:study`. Pendências relacionadas: R3, R5.

---

## Como verificar

```
npx tsc --noEmit && npm run lint
npm run test:srs && npm run test:auth && npm run test:study
```

Para provar que um teste de regressão pega o bug: restaure o arquivo de `origin/main` (`git checkout origin/main --
<arquivo>`), rode `npx tsx --conditions=react-server --test --test-name-pattern="B3" scripts/test-study.mts` e
veja falhar; depois volte a correção. Foi feito assim para B1, B2 e B3 nesta mudança.
