/**
 * Analytics do Controle de Compras:
 *  - Dashboard: limite total, comprado no mês, saldo, CMV% atual vs meta.
 *  - Resumo por comprador (limite × comprado no mês × saldo × status).
 *  - Projeção de pagamentos por MÊS × CATEGORIA: boletos do ERP (comprometido
 *    real, PurchaseCommit) + parcelas dos pedidos manuais (PurchaseOrder).
 *  - LIMITE POR MÊS = meta% × RECEITA LÍQUIDA do MÊS ANTERIOR (regra do cliente:
 *    limite de julho = %CMV ideal × Rec. Líq. de junho). Se o mês anterior ainda
 *    não tem receita na DRE, usa o último mês disponível (fallback sinalizado).
 *  - Histórico (aba Histórico): a mesma conta do mês corrente, para cada mês desde
 *    o 1º com boleto ou pedido.
 */
import { prisma } from '@/lib/prisma'
import { installments, ymKey, ymLabel, monthRange } from '@/lib/compras'
import { classificarMesesDre } from '@/lib/dre-meses'
import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const BOLETOS_CAT = 'Boletos a pagar (ERP)'
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim()
// veículo/equipamento não consome limite de compras
const ehImobilizado = (operacao: string | null) => norm(operacao).includes('IMOBILIZADO')
const HISTORICO_MAX_MESES = 24
const prevYm = (ym: string) => {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 2, 1))
  return ymKey(d)
}

export async function GET() {
  const [pedidos, commits, compradores, settings, importadas, ajustadas, mesesDre] = await Promise.all([
    prisma.purchaseOrder.findMany(),
    prisma.purchaseCommit.findMany(),
    prisma.comprador.findMany({ orderBy: { nome: 'asc' } }),
    prisma.purchaseSetting.findMany(),
    prisma.dreEntry.findMany({ where: { line: { in: ['RECEITA', 'DEDUCAO'] } }, select: { line: true, year: true, month: true, amount: true } }),
    // Ajustes manuais de conciliação da DRE também valem aqui: o limite tem de
    // sair da MESMA receita que a DRE mostra, senão as duas telas divergem.
    prisma.dreAjuste.findMany({ where: { line: { in: ['RECEITA', 'DEDUCAO'] } }, select: { line: true, year: true, month: true, amount: true } }),
    classificarMesesDre(),
  ])
  const recRows = [...importadas, ...ajustadas]

  const metaCmvPct = settings.find(s => s.key === 'metaCmvPct')?.value ?? 0.70

  // mês de referência = mês corrente (servidor, UTC) — precisa vir antes da receita
  const now = new Date()
  const curStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const refYm = ymKey(curStart)

  // ── Receita LÍQUIDA por mês (Bruta − Deduções) da DRE ──
  // Só meses FECHADOS, pela regra única de lib/dre-meses: anterior ao corrente
  // E com o razão inteiro. "Anterior ao corrente" sozinho não basta — a base da
  // DRE pode ter meses de PROJEÇÃO (títulos a receber/a pagar) e, na virada do
  // mês, o mês que acabou de passar entraria no limite mesmo sem ter sido
  // importado o fechamento.
  const recliq = new Map<string, number>()
  recRows.forEach(r => {
    const k = `${r.year}-${String(r.month).padStart(2, '0')}`
    if (k >= refYm || mesesDre.status[k] !== 'fechado') return
    recliq.set(k, (recliq.get(k) ?? 0) + (r.line === 'RECEITA' ? r.amount : -r.amount))
  })
  // "Último disponível" de um mês = o último mês com receita ANTES dele. Para o
  // corrente e os futuros é o último fechado; para um mês do histórico, nunca um
  // mês que veio depois dele.
  const mesesRec = Array.from(recliq.keys()).sort()
  const ultimoAntes = (ym: string) => mesesRec.filter(k => k < ym).pop() ?? null

  // Limite de um mês (regra do cliente, automática):
  //  · se os 3 meses-calendário ANTERIORES têm receita líquida na DRE → meta% × MÉDIA dos 3;
  //  · senão, meta% × Rec.Líq. do mês anterior;
  //  · senão, último mês disponível (fallback sinalizado).
  const limitInfo = (ym: string): { limite: number; baseYm: string | null; exato: boolean; modo: '3m' | '1m' | 'fallback' } => {
    const p1 = prevYm(ym), p2 = prevYm(p1), p3 = prevYm(p2)
    if (recliq.has(p1) && recliq.has(p2) && recliq.has(p3)) {
      const media = ((recliq.get(p1) ?? 0) + (recliq.get(p2) ?? 0) + (recliq.get(p3) ?? 0)) / 3
      return { limite: media * metaCmvPct, baseYm: `${p3}…${p1}`, exato: true, modo: '3m' }
    }
    if (recliq.has(p1)) return { limite: (recliq.get(p1) ?? 0) * metaCmvPct, baseYm: p1, exato: true, modo: '1m' }
    const ultimo = ultimoAntes(ym)
    if (ultimo) return { limite: (recliq.get(ultimo) ?? 0) * metaCmvPct, baseYm: ultimo, exato: false, modo: 'fallback' }
    return { limite: 0, baseYm: null, exato: false, modo: 'fallback' }
  }

  const refLimit = limitInfo(refYm)
  // base de receita usada no limite do mês corrente (média dos 3 ou mês único)
  const receitaBase = metaCmvPct > 0 ? refLimit.limite / metaCmvPct : 0

  // ── Resumo por comprador (comprado NO MÊS pela data do pedido) ──
  const compradoNoMes = new Map<string, number>()
  pedidos.forEach(p => {
    if (ymKey(p.dataPedido) === refYm) compradoNoMes.set(p.comprador, (compradoNoMes.get(p.comprador) ?? 0) + p.valor)
  })
  const linhaComprador = (c: typeof compradores[number], comprado: number) => {
    const saldo = c.limite - comprado
    const util = c.limite > 0 ? comprado / c.limite : 0
    const status = c.limite <= 0 ? '—' : saldo < 0 ? '🔴 Estourado' : util > 0.9 ? '⚠️ Quase no limite' : '✅ OK'
    return { nome: c.nome, setor: c.setor, ativo: c.ativo, limite: c.limite, comprado, saldo, util, status }
  }
  const resumoCompradores = compradores.map(c => linhaComprador(c, compradoNoMes.get(c.nome) ?? 0))
  const limiteTotal = compradores.filter(c => c.ativo).reduce((s, c) => s + c.limite, 0)
  const compradoTotalMes = Array.from(compradoNoMes.values()).reduce((s, v) => s + v, 0)
  const cmvAtualPct = receitaBase > 0 ? compradoTotalMes / receitaBase : 0

  // ── Projeção: boletos do ERP + parcelas dos pedidos manuais, por mês × categoria ──
  const catOf = (p: typeof pedidos[number]) => p.categoria || 'Pedidos lançados'
  const bucket = new Map<string, Map<string, number>>()
  const bump = (k: string, cat: string, v: number) => {
    if (!bucket.has(k)) bucket.set(k, new Map())
    const cm = bucket.get(k)!
    cm.set(cat, (cm.get(cat) ?? 0) + v)
  }
  let maxDue = curStart
  // boletos (exclui imobilizado — veículo/equipamento não consome limite de compras)
  let boletosTotal = 0, boletosImobilizado = 0
  commits.forEach(c => {
    if (ehImobilizado(c.operacao)) { boletosImobilizado += c.valor; return }
    if (c.dueDate < curStart) return
    if (c.dueDate > maxDue) maxDue = c.dueDate
    bump(ymKey(c.dueDate), BOLETOS_CAT, c.valor)
    boletosTotal += c.valor
  })
  // pedidos manuais (parcelas) — só os ainda NÃO faturados: quando o pedido
  // vira boleto no ERP, o import do CashFlow marca 'Faturado' e ele sai daqui
  // (o valor já está na barra de boletos; somar os dois duplicaria).
  pedidos.filter(p => p.status !== 'Faturado').forEach(p => {
    installments(p).forEach(({ due, amount }) => {
      if (due < curStart) return
      if (due > maxDue) maxDue = due
      bump(ymKey(due), catOf(p), amount)
    })
  })

  const monthsSpan = (maxDue.getUTCFullYear() - curStart.getUTCFullYear()) * 12 + (maxDue.getUTCMonth() - curStart.getUTCMonth()) + 1
  const horizon = Math.min(24, Math.max(6, monthsSpan))
  const months = monthRange(curStart, horizon)

  const categorias = Array.from(new Set([
    ...(boletosTotal > 0 ? [BOLETOS_CAT] : []),
    ...pedidos.filter(p => p.status !== 'Faturado').map(catOf),
  ])).sort()

  const projecao = months.map(k => {
    const cm = bucket.get(k) ?? new Map<string, number>()
    const row: Record<string, number | string> = { ym: k, mes: ymLabel(k) }
    let total = 0
    categorias.forEach(cat => { const v = cm.get(cat) ?? 0; row[cat] = v; total += v })
    const li = limitInfo(k)
    row.total = total
    row.limite = li.limite
    row.folga = li.limite - total
    return row
  })

  const porCategoria = categorias.map(cat => ({
    categoria: cat,
    total: months.reduce((s, k) => s + (bucket.get(k)?.get(cat) ?? 0), 0),
  })).sort((a, b) => b.total - a.total)

  const comprometidoTotal = porCategoria.reduce((s, c) => s + c.total, 0)

  // ── KPIs do mês corrente — MESMA fonte do gráfico (reunião 2026-08-28):
  // limite = quanto pode VENCER no mês; um pedido parcelado consome o limite de
  // cada mês só pela parcela que vence nele, não pelo valor cheio no lançamento.
  const cmRef = bucket.get(refYm)
  const comprometidoMes = cmRef ? Array.from(cmRef.values()).reduce((s, v) => s + v, 0) : 0
  const comprometidoMesBoletos = cmRef?.get(BOLETOS_CAT) ?? 0
  const comprometidoMesPedidos = comprometidoMes - comprometidoMesBoletos
  const saldoMes = refLimit.limite - comprometidoMes
  const cmvRealPct = receitaBase > 0 ? comprometidoMes / receitaBase : 0
  const usoLimitePct = refLimit.limite > 0 ? comprometidoMes / refLimit.limite : 0

  // ── Histórico de utilização: a mesma conta dos KPIs acima, mês a mês, do 1º mês
  // com boleto ou pedido até o corrente (no máximo HISTORICO_MAX_MESES). Um mês que
  // já passou sai com os dados de HOJE: os boletos que venceram nele ficam na base
  // como estavam no último relatório que cobriu o mês (o import só troca a partir do
  // 1º vencimento do arquivo); as parcelas são as dos pedidos que ainda não viraram
  // boleto; e o limite usa a receita que a DRE mostra hoje, com a meta atual.
  const histBoletos = new Map<string, number>()
  const histPedidos = new Map<string, number>()
  const histComprado = new Map<string, Map<string, number>>()
  let primeiroYm = refYm
  commits.forEach(c => {
    if (ehImobilizado(c.operacao)) return
    const k = ymKey(c.dueDate)
    if (k > refYm) return
    histBoletos.set(k, (histBoletos.get(k) ?? 0) + c.valor)
    if (k < primeiroYm) primeiroYm = k
  })
  pedidos.filter(p => p.status !== 'Faturado').forEach(p => {
    installments(p).forEach(({ due, amount }) => {
      const k = ymKey(due)
      if (k > refYm) return
      histPedidos.set(k, (histPedidos.get(k) ?? 0) + amount)
      if (k < primeiroYm) primeiroYm = k
    })
  })
  pedidos.forEach(p => {
    const k = ymKey(p.dataPedido)
    if (k > refYm) return
    if (!histComprado.has(k)) histComprado.set(k, new Map())
    const m = histComprado.get(k)!
    m.set(p.comprador, (m.get(p.comprador) ?? 0) + p.valor)
    if (k < primeiroYm) primeiroYm = k
  })
  const histMinimo = ymKey(new Date(Date.UTC(curStart.getUTCFullYear(), curStart.getUTCMonth() - (HISTORICO_MAX_MESES - 1), 1)))
  const histInicio = primeiroYm < histMinimo ? histMinimo : primeiroYm
  const [hy, hm] = histInicio.split('-').map(Number)
  const histMeses = (curStart.getUTCFullYear() - hy) * 12 + (curStart.getUTCMonth() + 1 - hm) + 1
  const historico = monthRange(new Date(Date.UTC(hy, hm - 1, 1)), histMeses).map(ym => {
    const li = limitInfo(ym)
    const boletosMes = histBoletos.get(ym) ?? 0
    const pedidosMes = histPedidos.get(ym) ?? 0
    const comprometido = boletosMes + pedidosMes
    const receitaBaseMes = metaCmvPct > 0 ? li.limite / metaCmvPct : 0
    const comprado = histComprado.get(ym) ?? new Map<string, number>()
    return {
      ym, mes: ymLabel(ym), encerrado: ym < refYm,
      limite: li.limite, receitaBase: receitaBaseMes, base: { ym: li.baseYm, exato: li.exato, modo: li.modo },
      boletos: boletosMes, pedidos: pedidosMes, comprometido,
      saldo: li.limite - comprometido,
      usoLimitePct: li.limite > 0 ? comprometido / li.limite : 0,
      cmvPct: receitaBaseMes > 0 ? comprometido / receitaBaseMes : 0,
      compradoTotal: Array.from(comprado.values()).reduce((s, v) => s + v, 0),
      compradores: compradores.map(c => linhaComprador(c, comprado.get(c.nome) ?? 0)),
    }
  })

  return NextResponse.json({
    refYm, refLabel: ymLabel(refYm),
    receitaRef: { ym: refLimit.baseYm, value: receitaBase, exato: refLimit.exato, modo: refLimit.modo },
    metaCmvPct, limiteCmvMensal: refLimit.limite,
    comprometidoMes, comprometidoMesBoletos, comprometidoMesPedidos, saldoMes, cmvRealPct, usoLimitePct,
    limiteTotal, compradoTotalMes, saldoTotal: limiteTotal - compradoTotalMes, cmvAtualPct,
    resumoCompradores,
    categorias, months, projecao, porCategoria, comprometidoTotal,
    historico,
    nPedidos: pedidos.length,
    boletos: {
      count: commits.length, total: boletosTotal, imobilizadoExcluido: boletosImobilizado,
      importadoEm: commits.length ? commits.reduce((m, c) => c.importedAt > m ? c.importedAt : m, commits[0].importedAt) : null,
    },
  })
}
