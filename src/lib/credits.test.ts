import { describe, it, expect, beforeEach } from 'vitest';
import {
  debit, refund, renewIfDue, changePlan, planUsage, imageCost, InsufficientCreditsError,
  withCredits, getCredits, __resetCreditsForTests, type CreditState,
} from './credits';

const base = (over: Partial<CreditState> = {}): CreditState => ({
  plan: 'BASIC', planCredits: 100, purchased: 50, cycleStart: '2026-12-05', history: [], ...over,
});

describe('débito e estorno', () => {
  it('gasta a franquia antes do comprado', () => {
    const { state, split } = debit(base(), 120);
    expect(split).toEqual({ plan: 100, purchased: 20 });
    expect(state.planCredits).toBe(0);
    expect(state.purchased).toBe(30);
  });

  it('recusa quando não cabe no saldo somado', () => {
    expect(() => debit(base(), 151)).toThrow(InsufficientCreditsError);
  });

  it('estorno devolve para o mesmo lugar', () => {
    const { state, split } = debit(base(), 120);
    const back = refund(state, split);
    expect(back.planCredits).toBe(100);
    expect(back.purchased).toBe(50);
  });
});

describe('ciclo da franquia', () => {
  it('zera a sobra e credita a franquia nova na renovação', () => {
    const s = renewIfDue(base({ planCredits: 300 }), new Date('2027-01-06T12:00:00'));
    expect(s.planCredits).toBe(1500);
    expect(s.purchased).toBe(50);
    expect(s.cycleStart).toBe('2027-01-05');
    expect(s.history.map((h) => h.action)).toEqual(['PLAN_GRANT', 'PLAN_RESET']);
    expect(s.history[1].credits).toBe(-300);
  });

  it('não renova antes da data', () => {
    const s = renewIfDue(base(), new Date('2026-12-20T12:00:00'));
    expect(s).toEqual(base());
  });

  it('trial não renova', () => {
    const s = renewIfDue(base({ plan: 'TRIAL', planCredits: 10 }), new Date('2027-06-01T00:00:00'));
    expect(s.planCredits).toBe(10);
  });

  it('troca de plano credita a franquia do plano novo', () => {
    const s = changePlan(base(), 'PRO', new Date('2026-12-14T10:00:00'));
    expect(s.planCredits).toBe(5000);
    expect(s.cycleStart).toBe('2026-12-14');
  });

  it('uso da franquia', () => {
    expect(planUsage({ plan: 'BASIC', planCredits: 300 })).toBeCloseTo(0.8);
  });
});

describe('preços', () => {
  it('imagem por qualidade', () => {
    expect(imageCost('low')).toBe(8);
    expect(imageCost('medium', 20)).toBe(300);
    expect(imageCost('high')).toBe(30);
  });
});

describe('withCredits', () => {
  beforeEach(() => __resetCreditsForTests(base()));

  it('grava o débito quando dá certo', async () => {
    await withCredits(15, () => ({ action: 'LINKEDIN_AD_IMAGE', label: 'img' }), async () => 'url');
    expect(getCredits().planCredits).toBe(85);
    expect(getCredits().history[0]).toMatchObject({ action: 'LINKEDIN_AD_IMAGE', credits: -15 });
  });

  it('estorna quando a geração falha', async () => {
    await withCredits(15, () => ({ action: 'LINKEDIN_AD_IMAGE', label: 'img' }), async () => null);
    await expect(withCredits(15, () => ({ action: 'LINKEDIN_AD_IMAGE', label: 'img' }), async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(getCredits().planCredits).toBe(100);
    expect(getCredits().history).toHaveLength(0);
  });

  it('não chama a IA sem saldo', async () => {
    let called = false;
    await expect(withCredits(999, () => ({ action: 'LINKEDIN_AD_TEXT', label: 't' }), async () => { called = true; return true; }))
      .rejects.toBeInstanceOf(InsufficientCreditsError);
    expect(called).toBe(false);
  });
});
