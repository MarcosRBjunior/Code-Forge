/**
 * Escritas em série por chave (ex.: "progress:dsa/two-sum"): cada job só começa quando o anterior da MESMA chave
 * terminou, com sucesso ou erro. Chaves diferentes correm em paralelo.
 *
 * Por quê: marcar e desmarcar "concluído" (ou o favorito) em sequência dispara dois PUTs independentes, que podem
 * chegar ao servidor fora de ordem; o banco ficava com o penúltimo clique enquanto a tela mostrava o último
 * (docs/maquinas-de-estado.md, B5). Em série, a ordem de gravação é a ordem dos cliques.
 */
const tails = new Map<string, Promise<void>>();

export function enqueueWrite<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(job);
  // A cauda nunca rejeita: um erro não trava a fila nem vira rejeição não tratada.
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}
