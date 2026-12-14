import { Coins, RefreshCw, ShoppingCart, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import {
  useCredits, available, nextRenewal, planUsage, setPlan, buyPack, formatCredits,
  PLANS, CREDIT_PACKS, IMAGE_QUALITY, QUALITY_ORDER, TEXT_CREDITS, WARN_AT,
  type PlanId, type CreditEntry,
} from '@/lib/credits';

// Gerenciar Assinatura → créditos de IA.
//
// Proposta do plano de lançamento do LinkedIn Ads (13/12/2026): cada plano tem
// uma franquia de créditos por ciclo, gasta por todas as funções de IA no
// mesmo saldo e no mesmo histórico de hoje. A franquia zera a cada ciclo; o
// crédito comprado em pacote não expira e só é gasto depois dela.

// Custos que o produto já cobra hoje (maestro_api), para comparação.
const OTHER_COSTS = [
  { label: 'Dossiê de contato', credits: 30 },
  { label: 'Dossiê de conta', credits: 20 },
  { label: 'Pitch do dossiê', credits: 2 },
  { label: 'Notícias da conta', credits: 1 },
];

const fmtDate = (d: Date) => d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function origin(e: CreditEntry): string {
  if (!e.split) return '';
  const parts = [];
  if (e.split.plan) parts.push(`Franquia ${formatCredits(e.split.plan)}`);
  if (e.split.purchased) parts.push(`Comprados ${formatCredits(e.split.purchased)}`);
  return parts.join(' · ');
}

export function SubscriptionSettings() {
  const credits = useCredits();
  const plan = PLANS[credits.plan];
  const usage = planUsage(credits);
  const renewal = nextRenewal(credits);
  const total = available(credits);

  return (
    <section className="rounded-2xl border border-slate-200/70 bg-white">
      <header className="flex items-start justify-between gap-6 border-b border-slate-100 px-8 pb-5 pt-7">
        <div>
          <h2 className="text-[22px] font-semibold text-[#212A46]">Gerenciar Assinatura</h2>
          <p className="mt-1 text-sm text-slate-500">
            Plano, créditos de IA e o que cada ação consome. Todas as funções de IA gastam do mesmo saldo.
          </p>
        </div>
        <label className="flex shrink-0 flex-col gap-1 text-xs text-slate-500">
          Plano
          <select
            value={credits.plan}
            onChange={(e) => {
              setPlan(e.target.value as PlanId);
              toast(`Plano ${PLANS[e.target.value as PlanId].label}: franquia nova creditada.`);
            }}
            className="h-10 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-[#212A46]"
          >
            {(Object.keys(PLANS) as PlanId[]).map((id) => (
              <option key={id} value={id}>
                {PLANS[id].label} · {formatCredits(PLANS[id].allowance)} créditos{PLANS[id].renews ? '/mês' : ' (uma vez)'}
              </option>
            ))}
          </select>
        </label>
      </header>

      <div className="space-y-8 px-8 py-7">
        {/* Saldo em duas partes */}
        <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-4">
          <div className="rounded-xl border border-slate-200 p-5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-[#212A46]">Franquia do plano {plan.label}</span>
              <span className="flex items-center gap-1 text-xs text-slate-500">
                <RefreshCw className="h-3.5 w-3.5" />
                {renewal ? `Renova em ${fmtDate(renewal)}` : 'Uma vez, no início do teste'}
              </span>
            </div>
            <div className="mt-3 text-[28px] font-semibold text-[#212A46]">
              {formatCredits(credits.planCredits)}
              <span className="ml-1 text-sm font-normal text-slate-500">de {formatCredits(plan.allowance)}</span>
            </div>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100">
              <div
                className={`h-full rounded-full ${usage >= 1 ? 'bg-red-500' : usage >= WARN_AT ? 'bg-amber-500' : 'bg-[#FF5F39]'}`}
                style={{ width: `${Math.round(usage * 100)}%` }}
              />
            </div>
            <p className="mt-2 text-xs text-slate-500">
              {usage >= 1
                ? 'A franquia acabou neste ciclo. As ações de IA usam os créditos comprados.'
                : `${Math.round(usage * 100)}% usado neste ciclo. A sobra não acumula para o próximo.`}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 p-5">
            <span className="text-sm font-semibold text-[#212A46]">Créditos comprados</span>
            <div className="mt-3 text-[28px] font-semibold text-[#212A46]">{formatCredits(credits.purchased)}</div>
            <p className="mt-2 text-xs text-slate-500">Não expiram. São gastos depois da franquia.</p>
          </div>
          <div className="rounded-xl border border-[#FFD0C2] bg-[#FFF8F5] p-5">
            <span className="flex items-center gap-1.5 text-sm font-semibold text-[#212A46]">
              <Coins className="h-4 w-4 text-[#FF5F39]" /> Disponível agora
            </span>
            <div className="mt-3 text-[28px] font-semibold text-[#E54A26]">{formatCredits(total)}</div>
            <p className="mt-2 text-xs text-slate-500">Franquia mais comprados.</p>
          </div>
        </div>

        {/* Pacotes */}
        <div>
          <h3 className="text-sm font-semibold text-[#212A46]">Comprar créditos</h3>
          <p className="mt-0.5 text-xs text-slate-500">Para quando a franquia não basta. O pagamento é pelo Stripe, como hoje.</p>
          <div className="mt-3 grid grid-cols-2 gap-4">
            {CREDIT_PACKS.map((p) => (
              <div key={p.id} className="flex items-center justify-between rounded-xl border border-slate-200 p-4">
                <div>
                  <div className="text-sm font-semibold text-[#212A46]">
                    {formatCredits(p.credits)} créditos
                    {p.bonus > 0 && <span className="ml-1.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700">+{formatCredits(p.bonus)} de bônus</span>}
                  </div>
                  <div className="text-xs text-slate-500">{p.price}</div>
                </div>
                <button
                  type="button"
                  onClick={() => { buyPack(p.id); toast(`${formatCredits(p.credits + p.bonus)} créditos adicionados.`); }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#FF5F39] px-3.5 text-sm font-semibold text-white hover:bg-[#E54A26]"
                >
                  <ShoppingCart className="h-4 w-4" /> Comprar
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* Tabela de preços */}
        <div>
          <h3 className="text-sm font-semibold text-[#212A46]">Quanto custa cada ação de IA</h3>
          <div className="mt-3 grid grid-cols-2 gap-4">
            <div className="rounded-xl border border-slate-200">
              <div className="border-b border-slate-100 px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                Anúncios no LinkedIn
              </div>
              <ul className="divide-y divide-slate-100 text-sm">
                <li className="flex justify-between px-4 py-2.5">
                  <span>Texto do anúncio (por empresa)</span><span className="font-semibold">{TEXT_CREDITS}</span>
                </li>
                {QUALITY_ORDER.map((q) => (
                  <li key={q} className="flex justify-between px-4 py-2.5">
                    <span>
                      Imagem, {IMAGE_QUALITY[q].label}
                      <span className="ml-1.5 text-xs text-slate-400">{IMAGE_QUALITY[q].hint}</span>
                    </span>
                    <span className="font-semibold">{IMAGE_QUALITY[q].credits}</span>
                  </li>
                ))}
                <li className="flex justify-between px-4 py-2.5 text-slate-500">
                  <span>Aplicar textos e logos na imagem</span><span>sem custo</span>
                </li>
              </ul>
            </div>
            <div className="rounded-xl border border-slate-200">
              <div className="border-b border-slate-100 px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                Outras funções de IA
              </div>
              <ul className="divide-y divide-slate-100 text-sm">
                {OTHER_COSTS.map((c) => (
                  <li key={c.label} className="flex justify-between px-4 py-2.5">
                    <span>{c.label}</span><span className="font-semibold">{c.credits}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <p className="mt-2 text-xs text-slate-500">
            Se uma geração falhar, o crédito volta para o saldo. Gerar de novo cobra de novo.
          </p>
        </div>

        {/* Histórico */}
        <div>
          <h3 className="text-sm font-semibold text-[#212A46]">Histórico de créditos</h3>
          {credits.history.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500">Nada por aqui ainda.</p>
          ) : (
            <table className="mt-3 w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="py-2 font-semibold">Data</th>
                  <th className="py-2 font-semibold">Ação</th>
                  <th className="py-2 font-semibold">Origem</th>
                  <th className="py-2 text-right font-semibold">Créditos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {credits.history.slice(0, 50).map((e) => (
                  <tr key={e.id}>
                    <td className="py-2.5 text-slate-500">{fmtDateTime(e.at)}</td>
                    <td className="py-2.5 text-[#212A46]">
                      <span className="inline-flex items-center gap-1.5">
                        {(e.action === 'LINKEDIN_AD_IMAGE' || e.action === 'LINKEDIN_AD_TEXT') && <Sparkles className="h-3.5 w-3.5 text-[#FF5F39]" />}
                        {e.label}
                      </span>
                      {e.meta?.model && <span className="ml-2 text-xs text-slate-400">{e.meta.model}</span>}
                    </td>
                    <td className="py-2.5 text-xs text-slate-500">{origin(e)}</td>
                    <td className={`py-2.5 text-right font-semibold ${e.credits < 0 ? 'text-slate-700' : 'text-emerald-600'}`}>
                      {e.credits > 0 ? '+' : ''}{formatCredits(e.credits)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </section>
  );
}
