import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CreativeStep } from './CreativeStep';
import { createDefaultCreativeData, type CreativeData } from './types';
import { createDefaultBrandKit } from './brandKit';
import * as ai from '@/lib/ai';
import { __resetCreditsForTests, getCredits, type CreditState } from '@/lib/credits';

afterEach(cleanup);

vi.mock('@/lib/ai', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai')>()),
  fetchClientVoice: vi.fn().mockResolvedValue({
    voice: '', brand_context: '', website_url: '',
    product_service: '', audience_market: '', persona: '',
  }),
  saveClientVoice: vi.fn().mockResolvedValue(undefined),
  generateBaseImage: vi.fn().mockResolvedValue({ success: true, url: 'https://x/base.png', filename: 'base.png', model: 'gemini-3-pro-image-preview' }),
  generateCopy: vi.fn().mockResolvedValue({ headline: 'ABM sem planilha para o Nubank', bodyText: 'Menos retrabalho. Mais contas certas.' }),
  fetchBrandBrief: vi.fn().mockResolvedValue(null),
  composeLogoOverlay: vi.fn().mockResolvedValue({ success: true, url: 'https://x/final.png', filename: 'final.png' }),
}));

const targeting = {
  companies: { included: [{ id: 'c1', label: 'Nubank' }], excluded: [] },
  defaultTargeting: {
    locations: { included: [], excluded: [] },
    seniorities: { included: [], excluded: [] },
    jobFunctions: { included: [], excluded: [] },
    jobTitles: { included: [], excluded: [] },
    yearsOfExperience: { included: [], excluded: [] },
  },
  overrides: {},
};

function Host({ initial }: { initial?: Partial<CreativeData> }) {
  const [data, setData] = useState<CreativeData>({ ...createDefaultCreativeData(), ...initial });
  return (
    <CreativeStep
      selectedAccounts={[]}
      targetingData={targeting as never}
      creativeData={data}
      onCreativeChange={setData}
      campaignId="camp-1"
    />
  );
}

const renderStep = (initial?: Partial<CreativeData>) =>
  render(<MemoryRouter><Host initial={initial} /></MemoryRouter>);
const goTo = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const openCard = (title: string) =>
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${title}$`) }));

const wallet = (over: Partial<CreditState>): CreditState => ({
  plan: 'BASIC', planCredits: 1000, purchased: 0, cycleStart: new Date().toISOString().slice(0, 10), history: [], ...over,
});

describe('CreativeStep — créditos e qualidade da imagem', () => {
  beforeEach(() => vi.mocked(ai.generateBaseImage).mockClear());

  it('a qualidade escolhida vai ao servidor e o débito entra no histórico', async () => {
    __resetCreditsForTests(wallet({}));
    renderStep();
    goTo(/Template global/);
    openCard('Imagem');
    goTo(/Gerar com IA/);

    // Padrão vem marcado; troca para Alta.
    expect(screen.getByRole('radio', { name: /Padrão/ })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: /Alta/ }));
    goTo(/Gerar imagem com IA/);

    await waitFor(() => expect(ai.generateBaseImage).toHaveBeenCalledWith(expect.objectContaining({ quality: 'high' })));
    await waitFor(() => expect(getCredits().planCredits).toBe(970));
    expect(getCredits().history[0]).toMatchObject({ action: 'LINKEDIN_AD_IMAGE', credits: -30, meta: { quality: 'high' } });
  });

  it('falha na geração devolve o crédito', async () => {
    __resetCreditsForTests(wallet({}));
    vi.mocked(ai.generateBaseImage).mockRejectedValueOnce(new Error('Gemini 500'));
    renderStep();
    goTo(/Template global/);
    openCard('Imagem');
    goTo(/Gerar com IA/);
    goTo(/Gerar imagem com IA/);

    await waitFor(() => expect(ai.generateBaseImage).toHaveBeenCalled());
    await waitFor(() => expect(getCredits().planCredits).toBe(1000));
    expect(getCredits().history).toHaveLength(0);
  });

  it('sem saldo o botão de imagem fica desativado e a IA não é chamada', () => {
    __resetCreditsForTests(wallet({ planCredits: 5 }));
    renderStep();
    goTo(/Template global/);
    openCard('Imagem');
    goTo(/Gerar com IA/);

    expect(screen.getByRole('button', { name: /Gerar imagem com IA/ })).toBeDisabled();
    expect(ai.generateBaseImage).not.toHaveBeenCalled();
  });

  it('gerar para todas sem saldo avisa e oferece comprar créditos, sem cobrar nada', () => {
    __resetCreditsForTests(wallet({ planCredits: 1 }));
    renderStep({ imageMode: 'ai', brandKit: { ...createDefaultBrandKit(), voice: 'Direto.' } });
    goTo(/Template global/);
    goTo(/Gerar para a empresa/);

    expect(screen.getByText(/Créditos insuficientes/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Comprar créditos' })).toBeInTheDocument();
    expect(ai.generateCopy).not.toHaveBeenCalled();
    expect(getCredits().planCredits).toBe(1);
  });

  it('empresa com base própria: "Gerar imagem" refaz a base com o prompt e a qualidade atuais', async () => {
    __resetCreditsForTests(wallet({}));
    renderStep({
      imageMode: 'ai',
      imageQuality: 'high',
      overrides: {
        c1: { imageMode: 'ai', baseImageUrl: 'https://x/antiga.png', baseImageSource: 'ai', basePrompt: 'ilustração realista de uma orquestra' },
      },
    });
    goTo(/Nubank/);
    openCard('Imagem');
    fireEvent.click(screen.getByRole('button', { name: /^Gerar imagem$/ }));

    await waitFor(() => expect(ai.generateBaseImage).toHaveBeenCalledWith(
      expect.objectContaining({ quality: 'high', prompt_brief: 'ilustração realista de uma orquestra' }),
    ));
    await waitFor(() => expect(getCredits().planCredits).toBe(970));
  });
});
