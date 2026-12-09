import {
  arrow,
  autoUpdate,
  FloatingArrow,
  FloatingPortal,
  flip,
  offset,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from "@floating-ui/react";
import { clsx } from "clsx";
import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from "react";

export type TooltipPlacement = "top" | "bottom" | "left" | "right";

interface TooltipProps {
  /** Tooltip text. `null`/`undefined` disables the tooltip entirely, so a
   * label that isn't known yet (e.g. a prop that may be `undefined`) doesn't
   * wrap the trigger in a pointless provider. */
  label: ReactNode;
  /** The single element that opens the tooltip on hover/focus. It must
   * forward a ref and spread the event handlers it's given — plain DOM
   * elements and the design system's `<Button>` both do. */
  children: ReactElement;
  placement?: TooltipPlacement;
  /** Show an arrow pointing at the trigger. Off by default: the icons this
   * tooltip annotates sit in dense toolbars, where an arrow adds visual
   * noise and can collide with neighboring buttons. */
  arrow?: boolean;
}

const APPEAR_DELAY_MS = 250;

/** Local substitution for the browser's native `title=`, which on WebKit waits
 * ~1s before showing, can't be styled, and renders inside the OS's own
 * tooltip layer (often behind the window on this system). Styled with the
 * app's design tokens and positioned by @floating-ui with flipping/shifting,
 * so it stays on-screen at the window edges.
 *
 * Focus opens it too (keyboard users get the same hint), and it closes on
 * blur/escape. Rendered in a fixed-position portal at the document root so
 * ancestors with `overflow: hidden` (the sidebar, the changes pane) don't
 * clip it. */
export function Tooltip({
  label,
  children,
  placement = "top",
  arrow: withArrow = false,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const arrowRef = useRef<SVGSVGElement>(null);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement,
    middleware: [
      offset(6),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      withArrow ? arrow({ element: arrowRef }) : undefined,
    ],
    whileElementsMounted: autoUpdate,
  });

  // Delay is on hover only: focus (keyboard) opens immediately, the way a
  // focused control's hint should.
  const hover = useHover(context, {
    move: false,
    delay: { open: APPEAR_DELAY_MS, close: 0 },
  });
  const focus = useFocus(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "tooltip" });
  const { getReferenceProps, getFloatingProps } = useInteractions([
    hover,
    focus,
    dismiss,
    role,
  ]);

  if (label === null || label === undefined || label === "") return children;

  // Floating UI's reference props include a `ref`; merge it with any ref the
  // child already carries so wrappers that hold their own ref keep working.
  const childProps = children.props as { ref?: Ref<Element> };

  return (
    <>
      {cloneElement(children, {
        ...getReferenceProps({ ref: childProps.ref }),
        ref: refs.setReference,
      } as never)}
      {open && (
        <FloatingPortal>
          <div
            ref={refs.setFloating}
            {...getFloatingProps()}
            style={floatingStyles}
            className={clsx(
              "tooltip z-[100] max-w-64 py-1 px-2 rounded-sm",
              "bg-surface-2 text-text text-label font-medium leading-snug",
              "shadow-[0_2px_8px_rgba(0,0,0,0.45)] select-none pointer-events-none",
            )}
          >
            {label}
            {withArrow && (
              <FloatingArrow
                ref={arrowRef}
                context={context}
                className="fill-surface-2"
                tipRadius={2}
              />
            )}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
