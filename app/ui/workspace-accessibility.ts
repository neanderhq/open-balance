"use client";

import { useEffect, type RefObject } from "react";

/** Coordinate keyboard focus with the pinned collection and phone-rail overlays. */
export function useWorkspaceAccessibility(shell: RefObject<HTMLDivElement | null>, ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const framework = shell.current;
    const workspace = framework?.querySelector(".at-workspace");
    const rail = workspace?.querySelector<HTMLElement>(".at-workspace__navigation");
    const main = workspace?.querySelector<HTMLElement>(".at-workspace__main");
    const opener = workspace?.querySelector<HTMLButtonElement>(".at-workspace__menu-button");
    if (!framework || !workspace || !rail || !main || !opener) return;

    const phone = window.matchMedia("(max-width: 720px)");
    let open = false;
    let collection: HTMLElement | null = null;
    let detailOpen = false;
    let recordTrigger: HTMLElement | null = null;

    function sync() {
      const nextCollection = workspace!.querySelector<HTMLElement>(".at-framework__object-collection");
      const nextDetail = workspace!.querySelector<HTMLElement>(".at-framework__record-drawer.is-open");
      const billingDetails = nextDetail?.querySelector<HTMLElement>(".at-record-page__metadata");
      if (billingDetails) {
        billingDetails.tabIndex = 0;
        billingDetails.setAttribute("role", "region");
        billingDetails.setAttribute("aria-label", "Customer billing details");
      }
      if (nextCollection && nextDetail && !detailOpen) {
        const active = document.activeElement;
        recordTrigger = active instanceof HTMLElement && nextCollection.contains(active) ? active : null;
        workspace!.querySelector<HTMLButtonElement>('[aria-label="Close record"]')?.focus();
      }
      if (collection && collection !== nextCollection) collection.inert = false;
      collection = nextCollection;
      if (collection) collection.inert = Boolean(nextDetail);
      if (detailOpen && !nextDetail && recordTrigger?.isConnected) recordTrigger.focus();
      detailOpen = Boolean(nextDetail);
      if (!detailOpen) recordTrigger = null;

      for (const row of workspace!.querySelectorAll("tbody tr")) {
        const label = row.querySelector("[data-primary=true]")?.textContent?.trim();
        if (label) row.querySelector("[role=checkbox]")?.setAttribute("aria-label", "Select " + label);
      }

      const next = phone.matches && rail!.classList.contains("is-open");
      rail!.inert = phone.matches && !next;
      if (next) {
        rail!.setAttribute("role", "dialog");
        rail!.setAttribute("aria-label", "Navigation");
        rail!.setAttribute("aria-modal", "true");
        rail!.tabIndex = -1;
        workspace!.querySelector<HTMLElement>(".at-workspace__scrim")?.setAttribute("tabindex", "-1");
      } else {
        rail!.removeAttribute("role");
        rail!.removeAttribute("aria-label");
        rail!.removeAttribute("aria-modal");
        rail!.removeAttribute("tabindex");
      }
      if (open === next) return;
      open = next;
      main!.inert = open;
      if (open) rail!.focus();
      else if (phone.matches) opener!.focus();
    }

    function keyboard(event: KeyboardEvent) {
      if (!open || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element) || !rail!.contains(target)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        workspace!.querySelector<HTMLButtonElement>(".at-workspace__scrim")?.click();
        return;
      }
      if (event.key !== "Tab") return;
      const elements = Array.from(rail!.querySelectorAll<HTMLElement>(
        "button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex='-1'])",
      )).filter(element => element.getClientRects().length && element.tabIndex >= 0 && !element.closest("[inert]"));
      const first = elements[0];
      const last = elements.at(-1);
      if (event.shiftKey && (target === first || target === rail)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && target === last) {
        event.preventDefault();
        first?.focus();
      }
    }

    const observer = new MutationObserver(sync);
    observer.observe(workspace, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    // Radix portals place aria-hidden on this sibling while the menu owns focus.
    const modalObserver = new MutationObserver(() => {
      framework.inert = framework.getAttribute("data-aria-hidden") === "true";
    });
    modalObserver.observe(framework, { attributes: true, attributeFilter: ["data-aria-hidden"] });
    phone.addEventListener("change", sync);
    rail.addEventListener("keydown", keyboard);
    sync();
    return () => {
      observer.disconnect();
      modalObserver.disconnect();
      framework.inert = false;
      phone.removeEventListener("change", sync);
      rail.removeEventListener("keydown", keyboard);
      rail.inert = false;
      main.inert = false;
      if (collection) collection.inert = false;
    };
  }, [shell, ready]);
}
