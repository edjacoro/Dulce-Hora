/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Branch } from "./api";
import { setApiBranchScope } from "./api";

const STORAGE_KEY = "dulce-hora-active-branch-v1";

export function formatBranchName(name: string | undefined) {
  const normalized = name?.trim().toLowerCase() ?? "";
  if (!normalized || ["villa urquiza", "juramento", "juramento - villa urquiza", "juramento - v. urquiza"].includes(normalized)) {
    return "JURAMENTO - V. Urquiza";
  }
  if (["nahuel huapi", "n. huapi", "n. huapi - v. urquiza"].includes(normalized)) {
    return "N. HUAPI - V. Urquiza";
  }
  return name!.trim();
}

type BranchScopeValue = {
  branchId: string;
  branchName: string;
  consolidated: boolean;
  branches: Branch[];
  pendingBranches: Branch[];
  setBranchId: (branchId: string) => void;
};

const BranchScopeContext = createContext<BranchScopeValue | null>(null);

export function BranchScopeProvider({ branches, children }: { branches: Branch[]; children: ReactNode }) {
  const queryClient = useQueryClient();
  const activeBranches = useMemo(() => branches.filter((branch) => branch.active), [branches]);
  const pendingBranches = useMemo(() => branches.filter((branch) => !branch.active), [branches]);
  const defaultBranchId = activeBranches[0]?.id ?? "all";
  const [branchId, setBranchIdState] = useState(() => {
    const initial = defaultBranchId;
    setApiBranchScope(initial);
    return initial;
  });
  const effectiveBranchId =
    branchId === "all" || activeBranches.some((branch) => branch.id === branchId) ? branchId : defaultBranchId;

  useEffect(() => {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be disabled. */ }
    setApiBranchScope(effectiveBranchId);
  }, [effectiveBranchId]);

  const setBranchId = useCallback((nextBranchId: string) => {
    if (nextBranchId !== "all" && !activeBranches.some((branch) => branch.id === nextBranchId)) return;
    setApiBranchScope(nextBranchId);
    setBranchIdState(nextBranchId);
    void queryClient.invalidateQueries();
  }, [activeBranches, queryClient]);

  const selected = activeBranches.find((branch) => branch.id === effectiveBranchId);
  const value = useMemo(
    () => ({
      branchId: effectiveBranchId,
      branchName: effectiveBranchId === "all" ? "Consolidado" : formatBranchName(selected?.name),
      consolidated: effectiveBranchId === "all",
      branches: activeBranches,
      pendingBranches,
      setBranchId
    }),
    [activeBranches, effectiveBranchId, pendingBranches, selected, setBranchId]
  );

  return <BranchScopeContext.Provider value={value}>{children}</BranchScopeContext.Provider>;
}

export function useBranchScope() {
  const value = useContext(BranchScopeContext);
  if (!value) throw new Error("useBranchScope debe usarse dentro de BranchScopeProvider");
  return value;
}
