import { useSyncExternalStore } from 'react';

// Créditos de IA (Maestro Coins) no protótipo.
//
// Espelha o motor que o produto real já tem (maestro_api: CoinValidationGuard +
// CoinDebitInterceptor + maestro_coins_history), com a proposta do plano de
// lançamento do LinkedIn Ads (13/12/2026):
//
//   - Texto do anúncio custa 2 créditos; imagem custa 8, 15 ou 30 conforme a
//     qualidade (Rascunho, Padrão, Alta). O modelo muda, o prompt é o mesmo.
//   - Cada plano tem uma franquia de créditos por ciclo. A franquia zera a cada
//     ciclo e não acumula; o crédito comprado não expira e só é gasto depois da
//     franquia. O estorno devolve na mesma ordem.
//   - Reserva antes, estorna se a geração falhar e só então grava o histórico,
//     como o interceptor faz hoje.
//
// Sem backend de créditos no protótipo, o saldo vive no localStorage.

export type ImageQuality = 'low' | 'medium' | 'high';
export type PlanId = 'TRIAL' | 'BASIC' | 'PRO' | 'ENTERPRISE';

export const IMAGE_QUALITY: Record<ImageQuality, {
  label: string;
  credits: number;
  model: string;
  hint: string;
}> = {
  low: { label: 'Rascunho', credits: 8, model: 'Nano Banana', hint: 'Para testar ideias antes de gastar mais' },
  medium: { label: 'Padrão', credits: 15, model: 'Nano Banana 2', hint: 'Bom equilíbrio entre custo e acabamento' },
  high: { label: 'Alta', credits: 30, model: 'Nano Banana Pro', hint: 'Peça final, melhor acabamento' },
};
export const QUALITY_ORDER: ImageQuality[] = ['low', 'medium', 'high'];
export const DEFAULT_QUALITY: ImageQuality = 'medium';

export const TEXT_CREDITS = 2;

/** Acima disso, numa ação só, a tela pede confirmação antes de gerar. */
export const CONFIRM_ABOVE = 100;
/** Fração da franquia gasta que dispara o aviso. */
export const WARN_AT = 0.8;

export const PLANS: Record<PlanId, { label: string; allowance: number; renews: boolean }> = {
  TRIAL: { label: 'Trial', allowance: 300, renews: false },
  BASIC: { label: 'Basic', allowance: 1500, renews: true },
  PRO: { label: 'Pro', allowance: 5000, renews: true },
  ENTERPRISE: { label: 'Enterprise', allowance: 20000, renews: true },
};

export const CREDIT_PACKS = [
  { id: 'pack-600', credits: 600, bonus: 0, price: 'R$ 39,90' },
  { id: 'pack-7200', credits: 6000, bonus: 1200, price: 'R$ 399,00' },
] as const;

export type CreditAction =
  | 'LINKEDIN_AD_TEXT'
  | 'LINKEDIN_AD_IMAGE'
  | 'PLAN_GRANT'
  | 'PLAN_RESET'
  | 'PURCHASE';

export interface CreditEntry {
  id: string;
  at: string;              // ISO
  action: CreditAction;
  label: string;
  /** Negativo = débito, positivo = crédito. */
  credits: number;
  /** De onde saiu (débito) ou para onde foi (crédito). */
  split?: Split;
  meta?: { quality?: ImageQuality; model?: string; company?: string };
}

export interface Split { plan: number; purchased: number }

export interface CreditState {
  plan: PlanId;
  /** Franquia que ainda resta no ciclo. */
  planCredits: number;
  /** Créditos comprados em pacote: não expiram. */
  purchased: number;
  /** Início do ciclo atual (ISO, data). */
  cycleStart: string;
  history: CreditEntry[];
}

export class InsufficientCreditsError extends Error {
  readonly required: number;
  readonly available: number;
  constructor(required: number, available: number) {
    super(`Créditos insuficientes: a ação custa ${required} e o saldo é ${available}.`);
    this.name = 'InsufficientCreditsError';
    this.required = required;
    this.available = available;
  }
}

// ----------------- regras puras -----------------

export const available = (s: Pick<CreditState, 'planCredits' | 'purchased'>) => s.planCredits + s.purchased;

/** Franquia primeiro, depois o comprado. */
export function debit(s: CreditState, cost: number): { state: CreditState; split: Split } {
  const total = available(s);
  if (cost > total) throw new InsufficientCreditsError(cost, total);
  const fromPlan = Math.min(cost, s.planCredits);
  const split = { plan: fromPlan, purchased: cost - fromPlan };
  return {
    state: { ...s, planCredits: s.planCredits - split.plan, purchased: s.purchased - split.purchased },
    split,
  };
}

/** Devolve para o mesmo lugar de onde saiu. */
export function refund(s: CreditState, split: Split): CreditState {
  return { ...s, planCredits: s.planCredits + split.plan, purchased: s.purchased + split.purchased };
}

function addMonths(iso: string, n: number): Date {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  d.setMonth(d.getMonth() + n);
  return d;
}

export function nextRenewal(s: Pick<CreditState, 'plan' | 'cycleStart'>): Date | null {
  return PLANS[s.plan].renews ? addMonths(s.cycleStart, 1) : null;
}

const isoDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

let seq = 0;
const newId = () => `c${Date.now().toString(36)}${(seq++).toString(36)}`;

/**
 * Vira o ciclo quando a data de renovação passou: a sobra da franquia expira
 * (PLAN_RESET) e a franquia nova entra (PLAN_GRANT). No produto isso acontece
 * no `invoice.paid` do Stripe, com o id da fatura como `reference_id`.
 */
export function renewIfDue(s: CreditState, now: Date): CreditState {
  let state = s;
  let next = nextRenewal(state);
  while (next && next <= now) {
    const allowance = PLANS[state.plan].allowance;
    const at = next.toISOString();
    const history = [...state.history];
    if (state.planCredits > 0) {
      history.unshift({ id: newId(), at, action: 'PLAN_RESET', label: 'Sobra da franquia expirou', credits: -state.planCredits, split: { plan: state.planCredits, purchased: 0 } });
    }
    history.unshift({ id: newId(), at, action: 'PLAN_GRANT', label: `Franquia do plano ${PLANS[state.plan].label}`, credits: allowance, split: { plan: allowance, purchased: 0 } });
    state = { ...state, planCredits: allowance, cycleStart: isoDate(next), history };
    next = nextRenewal(state);
  }
  return state;
}

/** Troca de plano: a franquia nova vale a partir de hoje. */
export function changePlan(s: CreditState, plan: PlanId, now: Date): CreditState {
  const allowance = PLANS[plan].allowance;
  return {
    ...s,
    plan,
    planCredits: allowance,
    cycleStart: isoDate(now),
    history: [
      { id: newId(), at: now.toISOString(), action: 'PLAN_GRANT', label: `Franquia do plano ${PLANS[plan].label}`, credits: allowance, split: { plan: allowance, purchased: 0 } },
      ...s.history,
    ],
  };
}

export function purchase(s: CreditState, credits: number, label: string, now: Date): CreditState {
  return {
    ...s,
    purchased: s.purchased + credits,
    history: [
      { id: newId(), at: now.toISOString(), action: 'PURCHASE', label, credits, split: { plan: 0, purchased: credits } },
      ...s.history,
    ],
  };
}

/** Quanto da franquia do ciclo já foi gasto (0 a 1). */
export function planUsage(s: Pick<CreditState, 'plan' | 'planCredits'>): number {
  const allowance = PLANS[s.plan].allowance;
  return allowance ? Math.min(1, Math.max(0, (allowance - s.planCredits) / allowance)) : 0;
}

export function imageCost(quality: ImageQuality, count = 1) {
  return IMAGE_QUALITY[quality].credits * count;
}

export const formatCredits = (n: number) => n.toLocaleString('pt-BR');

export function seedState(now: Date): CreditState {
  // Ciclo começou no dia 5 do mês (ou do mês anterior, antes do dia 5).
  const start = new Date(now.getFullYear(), now.getMonth(), 5);
  if (start > now) start.setMonth(start.getMonth() - 1);
  return {
    plan: 'BASIC',
    planCredits: 1240,
    purchased: 600,
    cycleStart: isoDate(start),
    history: [
      { id: 'seed-2', at: new Date(start.getTime() + 2 * 86400000).toISOString(), action: 'LINKEDIN_AD_IMAGE', label: 'Imagem de anúncio LinkedIn (Padrão)', credits: -260, split: { plan: 260, purchased: 0 }, meta: { quality: 'medium' } },
      { id: 'seed-1', at: new Date(start.getTime() + 3600000).toISOString(), action: 'PLAN_GRANT', label: 'Franquia do plano Basic', credits: 1500, split: { plan: 1500, purchased: 0 } },
    ],
  };
}

// ----------------- store -----------------

const KEY = 'maestro.proto.credits.v1';

function load(): CreditState {
  const now = new Date();
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as CreditState;
      if (parsed && parsed.plan in PLANS && Number.isFinite(parsed.planCredits) && Number.isFinite(parsed.purchased)) {
        return renewIfDue({ ...parsed, history: parsed.history ?? [] }, now);
      }
    }
  } catch {
    /* sem storage ou JSON quebrado: começa do zero */
  }
  return seedState(now);
}

let current: CreditState = typeof window === 'undefined' ? seedState(new Date()) : load();
const listeners = new Set<() => void>();
const reservations = new Map<string, Split>();

function set(next: CreditState) {
  current = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ ...next, history: next.history.slice(0, 200) }));
  } catch {
    /* modo privado: fica só em memória */
  }
  listeners.forEach((l) => l());
}

export function getCredits(): CreditState {
  return current;
}

export function useCredits(): CreditState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** Reserva o custo (lança InsufficientCreditsError se não couber). */
export function reserveCredits(cost: number): string {
  const { state, split } = debit(current, cost);
  const id = newId();
  reservations.set(id, split);
  set(state);
  return id;
}

/** A geração falhou: devolve a reserva. */
export function releaseCredits(id: string) {
  const split = reservations.get(id);
  if (!split) return;
  reservations.delete(id);
  set(refund(current, split));
}

/** A geração deu certo: a reserva vira débito no histórico. */
export function commitCredits(id: string, entry: Pick<CreditEntry, 'action' | 'label' | 'meta'>) {
  const split = reservations.get(id);
  if (!split) return;
  reservations.delete(id);
  set({
    ...current,
    history: [
      { id, at: new Date().toISOString(), credits: -(split.plan + split.purchased), split, ...entry },
      ...current.history,
    ],
  });
}

/**
 * Envolve uma chamada de IA: reserva, roda, e grava ou estorna. `run` devolve
 * `false`/`null` para falha tratada (o estorno também acontece).
 */
export async function withCredits<T>(
  cost: number,
  entry: (result: T) => Pick<CreditEntry, 'action' | 'label' | 'meta'>,
  run: () => Promise<T>,
): Promise<T> {
  const id = reserveCredits(cost);
  try {
    const result = await run();
    if (result === null || result === undefined || result === (false as unknown as T)) releaseCredits(id);
    else commitCredits(id, entry(result));
    return result;
  } catch (err) {
    releaseCredits(id);
    throw err;
  }
}

export function setPlan(plan: PlanId) {
  set(changePlan(current, plan, new Date()));
}

export function buyPack(packId: string) {
  const pack = CREDIT_PACKS.find((p) => p.id === packId);
  if (!pack) return;
  const total = pack.credits + pack.bonus;
  set(purchase(current, total, `Pacote de ${formatCredits(total)} créditos`, new Date()));
}

/** Só para testes. */
export function __resetCreditsForTests(state?: CreditState) {
  reservations.clear();
  current = state ?? seedState(new Date());
  listeners.forEach((l) => l());
}
