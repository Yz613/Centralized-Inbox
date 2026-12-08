import React, { useEffect, useId, useRef, useState } from 'react';
import type { Project } from '../types';

interface ProjectMoveMenuProps {
  projects: Project[];
  currentProjectId?: string;
  onSelectProject: (projectId: string) => void;
  triggerLabel: string;
  triggerTitle?: string;
  triggerClassName?: string;
  triggerStyle?: React.CSSProperties;
  triggerContent: React.ReactNode;
  heading?: string;
  extraContent?: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
  stopPropagation?: boolean;
}

const supportsNativePopover = () =>
  typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;

const supportsInvokerCommands = () =>
  typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;

const supportsAnchorPositioning = () =>
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

const supportsFocusGroup = () =>
  typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;

export const ProjectMoveMenu: React.FC<ProjectMoveMenuProps> = ({
  projects,
  currentProjectId,
  onSelectProject,
  triggerLabel,
  triggerTitle,
  triggerClassName,
  triggerStyle,
  triggerContent,
  heading = 'Move to project',
  extraContent,
  onOpenChange,
  stopPropagation = false,
}) => {
  const reactId = useId().replace(/:/g, '');
  const triggerId = `proj-move-trigger-${reactId}`;
  const menuId = `proj-move-menu-${reactId}`;

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const enterOnOpenRef = useRef(false);
  const pointerPressedRef = useRef(false);

  const [isOpen, setIsOpen] = useState(false);
  const nativePopover = supportsNativePopover();

  const positionFallback = () => {
    const popover = popoverRef.current;
    const trigger = triggerRef.current;
    if (!popover || !trigger || supportsAnchorPositioning()) return;
    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = popover.getBoundingClientRect();
    const pad = 8;
    let top = triggerRect.bottom + 4;
    if (top + menuRect.height > window.innerHeight - pad && triggerRect.top - menuRect.height - 4 >= pad) {
      top = triggerRect.top - menuRect.height - 4;
    }
    let left = triggerRect.left;
    if (left + menuRect.width > window.innerWidth - pad) {
      left = Math.max(pad, triggerRect.right - menuRect.width);
    }
    popover.style.left = `${Math.max(pad, left)}px`;
    popover.style.top = `${Math.max(pad, top)}px`;
  };

  const getMenuItems = (): HTMLButtonElement[] => {
    const group = groupRef.current;
    if (!group) return [];
    return Array.from(group.querySelectorAll<HTMLButtonElement>('button')).filter(
      (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true'
    );
  };

  const hideMenu = (restoreFocus = false) => {
    const popover = popoverRef.current;
    if (nativePopover && popover) {
      try {
        if (popover.matches(':popover-open')) {
          popover.hidePopover();
        }
      } catch {
        setIsOpen(false);
      }
    } else {
      setIsOpen(false);
    }
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  };

  const openMenuFromScript = (enterFirst: boolean) => {
    enterOnOpenRef.current = enterFirst;
    const popover = popoverRef.current;
    const trigger = triggerRef.current;
    if (nativePopover && popover) {
      try {
        if (!popover.matches(':popover-open')) {
          (popover as any).showPopover(trigger ? { source: trigger } : undefined);
        } else if (enterFirst) {
          getMenuItems()[0]?.focus({ preventScroll: true });
        }
      } catch {
        try {
          popover.showPopover();
        } catch {
          setIsOpen(true);
        }
      }
    } else {
      setIsOpen(true);
      if (enterFirst) {
        requestAnimationFrame(() => getMenuItems()[0]?.focus({ preventScroll: true }));
      }
    }
  };

  // Sync native Popover toggle events, fallback positioning, and keyboard focus entry
  useEffect(() => {
    const popover = popoverRef.current;
    if (!nativePopover || !popover) return;

    const handleToggle = (e: Event) => {
      const toggleEvent = e as ToggleEvent;
      const opened = toggleEvent.newState === 'open';
      setIsOpen(opened);
      onOpenChange?.(opened);
      if (opened) {
        requestAnimationFrame(() => {
          positionFallback();
          if (enterOnOpenRef.current) {
            enterOnOpenRef.current = false;
            getMenuItems()[0]?.focus({ preventScroll: true });
          }
        });
      } else {
        enterOnOpenRef.current = false;
      }
    };

    popover.addEventListener('toggle', handleToggle);
    return () => popover.removeEventListener('toggle', handleToggle);
  }, [nativePopover, onOpenChange]);

  // Apply ARIA menu roles only when native focusgroup is unsupported (Modern Web Guidance)
  useEffect(() => {
    const group = groupRef.current;
    if (!group || supportsFocusGroup()) return;
    group.setAttribute('role', 'menu');
    group.querySelectorAll('button:not([role])').forEach((btn) => {
      btn.setAttribute('role', 'menuitem');
    });
  }, [isOpen, projects.length]);

  // Close menu when focus moves outside the menu system
  useEffect(() => {
    if (!isOpen) return;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      hideMenu(false);
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [isOpen]);

  // Legacy fallback click-outside close when native popover is unavailable
  useEffect(() => {
    if (nativePopover || !isOpen) return;
    onOpenChange?.(true);
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setIsOpen(false);
      onOpenChange?.(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [nativePopover, isOpen, onOpenChange]);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (stopPropagation) e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      openMenuFromScript(true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      enterOnOpenRef.current = true;
    }
  };

  const handleTriggerClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) e.stopPropagation();
    const fromPointer = pointerPressedRef.current;
    pointerPressedRef.current = false;
    enterOnOpenRef.current = !fromPointer;

    if (!nativePopover) {
      setIsOpen((prev) => {
        const next = !prev;
        onOpenChange?.(next);
        return next;
      });
      return;
    }

    if (!supportsInvokerCommands()) {
      const popover = popoverRef.current;
      if (!popover) return;
      if (popover.matches(':popover-open')) {
        hideMenu(false);
      } else {
        openMenuFromScript(!fromPointer);
      }
    }
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (stopPropagation) e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hideMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      hideMenu(false);
      return;
    }
    if (e.key === 'Home' || e.key === 'End' || (!supportsFocusGroup() && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) {
      const items = getMenuItems();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let nextIdx = 0;
      if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = items.length - 1;
      else if (e.key === 'ArrowDown') nextIdx = current < 0 ? 0 : (current + 1) % items.length;
      else if (e.key === 'ArrowUp') nextIdx = current <= 0 ? items.length - 1 : current - 1;
      e.preventDefault();
      items[nextIdx]?.focus({ preventScroll: true });
    }
  };

  const invokerAttrs =
    nativePopover && supportsInvokerCommands()
      ? ({ commandfor: menuId, command: 'toggle-popover' } as Record<string, string>)
      : {};

  return (
    <div
      className="relative inline-flex"
      onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
    >
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={triggerTitle || triggerLabel}
        style={triggerStyle}
        className={triggerClassName}
        onPointerDown={() => {
          pointerPressedRef.current = true;
        }}
        onKeyDown={handleTriggerKeyDown}
        onClick={handleTriggerClick}
        {...invokerAttrs}
      >
        {triggerContent}
      </button>

      {/* Immediately after trigger so browsers add no implicit aria-details */}
      <div
        ref={popoverRef}
        id={menuId}
        {...(nativePopover ? ({ popover: 'auto' } as Record<string, string>) : {})}
        className={
          nativePopover
            ? 'mwg-menu-popover'
            : isOpen
            ? 'absolute right-0 top-full mt-1 z-50'
            : 'hidden'
        }
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
      >
        <div
          ref={groupRef}
          {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
          aria-labelledby={triggerId}
          onKeyDown={handleMenuKeyDown}
          className="mwg-menu-group w-56 rounded-2xl border border-slate-200 bg-white shadow-xl py-1.5 text-xs text-[#1f1f1f]"
        >
          <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 select-none">
            {heading}
          </div>

          {projects.length === 0 ? (
            <div className="px-3 py-2 text-slate-500">No projects yet</div>
          ) : (
            <div role="group" aria-label={heading} className="px-1 space-y-0.5 max-h-64 overflow-y-auto">
              {projects.map((proj) => {
                const isCurrent = Boolean(currentProjectId && proj.id === currentProjectId);
                return (
                  <button
                    key={proj.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    onClick={(e) => {
                      if (stopPropagation) e.stopPropagation();
                      onSelectProject(proj.id);
                      hideMenu(false);
                    }}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-xl text-left transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                      isCurrent
                        ? 'bg-blue-50/80 text-blue-950 font-bold'
                        : 'hover:bg-slate-100 text-[#1f1f1f] font-medium'
                    }`}
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0 border border-black/15"
                      style={{ backgroundColor: proj.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate flex-1">{proj.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {extraContent && (
            <>
              <hr aria-hidden="true" className="my-1.5 border-slate-100" />
              <div
                onClick={() => hideMenu(false)}
                className="px-1 space-y-0.5"
              >
                {extraContent}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
