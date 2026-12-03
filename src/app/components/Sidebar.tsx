import {
  Home,
  User,
  Play,
  BarChart2,
  List,
  Rocket,
  HelpCircle,
  Settings,
  Building2,
  Users,
  FolderOpen,
  PieChart,
  FileText,
  MessageSquare,
  Megaphone,
  Target,
  HeartPulse,
  LayoutTemplate,
} from "lucide-react";
import { useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { AIAssistant } from "./AIAssistant";

interface SidebarProps {
  activePage?: string;
  onNavigate?: (page: string) => void;
}

const navItems = [
  { icon: Home, key: "home" },
  { icon: User, key: "person", active: true },
  { icon: Megaphone, key: "gtm" },
  { icon: Play, key: "plays" },
  { icon: LayoutTemplate, key: "landing-pages" },
  { icon: BarChart2, key: "analytics" },
  { icon: Rocket, key: "marketplace" },
  { icon: Target, key: "campaigns" },
  { icon: HeartPulse, key: "uso-clientes" },
  { icon: Settings, key: "integrations" },
];

const audienceItems = [
  { label: "Contas", icon: Building2, key: "contas" },
  { label: "Contatos", icon: Users, key: "contatos" },
  { label: "Lista de contas", icon: List, key: "lista-contas" },
  { label: "Segmentos", icon: PieChart, key: "segmentos" },
];

export function Sidebar(_props: SidebarProps = {}) {
  const [showAIAssistant, setShowAIAssistant] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  // Primeiro segmento do path: uma rota aninhada (`/uso-clientes/:id`) precisa
  // manter aceso o ícone do seu pai. `pathname.slice(1)` devolvia
  // "uso-clientes/abc", que não casa com chave nenhuma, e a sidebar apagava.
  const currentPage = location.pathname.split("/")[1] || "home";

  return (
    <div className="flex h-full" style={{ minHeight: "100vh" }}>
      {/* Icon nav column */}
      <div
        className="flex flex-col items-center py-4 gap-1 shrink-0"
        style={{ width: 64, background: "#212A46" }}
      >
        {/* Logo */}
        <div className="mb-6 mt-1">
          <div
            className="flex items-center justify-center rounded-lg"
            style={{ width: 44, height: 44, background: "#FF5F39" }}
          >
            <svg width="24" height="27" viewBox="0 0.5 20.2 22.7" fill="none" aria-label="Maestro">
              {/* Símbolo oficial da Maestro (as notas do logo da marca) */}
              <path
                d="M19.98 12.217V1.647a.936.936 0 0 0-.932-.936h-7.659a.936.936 0 0 0-.932.937V5.19H3.732a.935.935 0 0 0-.932.937v13.156a2.83 2.83 0 0 0-.452-.036C1.06 19.248 0 20.086 0 21.12c0 1.035 1.044 1.874 2.33 1.874 1.085 0 1.997-.596 2.258-1.404a.942.942 0 0 0 .056-.237 1.52 1.52 0 0 0 .019-.233c0-.069.002-.062.002-.203V7.067h5.792v2.286c0 .024 0 .047.003.071v5.264a2.946 2.946 0 0 0-.478-.04c-1.287 0-2.33.839-2.33 1.874 0 1.035 1.043 1.873 2.33 1.873 1.212 0 2.208-.742 2.32-1.692a.897.897 0 0 0 .023-.202V6.13c0-.024 0-.047-.003-.07V2.583h5.792v7.89a3.264 3.264 0 0 0-.62-.058c-1.373 0-2.487.838-2.487 1.873 0 1.035 1.114 1.874 2.487 1.874 1.372 0 2.486-.839 2.486-1.874v-.072Z"
                fill="white"
              />
            </svg>
          </div>
        </div>

        {/* Nav icons */}
        <div className="flex flex-col gap-1 w-full items-center flex-1 justify-center">
          {navItems.map(({ icon: Icon, key }) => {
            const pageKey = key === "analytics" ? "dashboard" : key === "person" ? "contas" : key;
            const isActive = currentPage === pageKey;

            return (
              <button
                key={key}
                onClick={() => navigate(pageKey === "home" ? "/" : "/" + pageKey)}
                className="flex items-center justify-center rounded-lg transition-colors"
                style={{
                  width: 44,
                  height: 44,
                  background: isActive ? "#FF5F39" : "transparent",
                  color: isActive ? "white" : "rgba(255,255,255,0.6)",
                }}
              >
                <Icon size={20} />
              </button>
            );
          })}
        </div>

        {/* Bottom icons */}
        <div className="flex flex-col gap-1 items-center pb-2">
          {/* AI Assistant Button */}
          <button
            onClick={() => setShowAIAssistant(true)}
            className="relative flex items-center justify-center rounded-lg transition-colors hover:bg-white/10 mb-2"
            style={{ width: 44, height: 44, color: "white" }}
          >
            <MessageSquare size={20} />
            <div className="absolute -top-1 -right-1 w-3 h-3 bg-[#FF5F39] rounded-full border-2 border-[#212A46]" />
          </button>

          {/* PT/EN toggle */}
          <div className="flex items-center gap-1 mb-2">
            <span className="text-white" style={{ fontSize: 9, fontWeight: 600 }}>PT</span>
            <div
              className="rounded-full flex items-center px-0.5"
              style={{ width: 26, height: 14, background: "#FF5F39" }}
            >
              <div className="rounded-full bg-white" style={{ width: 10, height: 10, marginLeft: "auto" }} />
            </div>
            <span style={{ fontSize: 9, fontWeight: 600, color: "rgba(255,255,255,0.5)" }}>EN</span>
          </div>
          <button
            className="flex items-center justify-center rounded-full"
            style={{ width: 40, height: 40, border: "2px solid rgba(255,255,255,0.5)", color: "white" }}
          >
            <HelpCircle size={18} />
          </button>
          <button
            onClick={() => navigate("/configuracoes")}
            aria-label="Configurações"
            className="flex items-center justify-center rounded-lg transition-colors"
            style={{
              width: 40,
              height: 40,
              background: currentPage === "configuracoes" ? "#FF5F39" : "transparent",
              color: currentPage === "configuracoes" ? "white" : "rgba(255,255,255,0.7)",
            }}
          >
            <Settings size={20} />
          </button>
        </div>
      </div>

      {/* Sub-navigation panel removed */}
      <AIAssistant isOpen={showAIAssistant} onClose={() => setShowAIAssistant(false)} />
    </div>
  );
}