<script lang="ts">
	import { getContext, onMount, untrack, type Snippet } from 'svelte';
	import { type MenuButtonsContext } from '../Menu/MenuButtons.svelte';
	import { type ButtonBarContext } from './ButtonBar.svelte';
	import { type NavAction, type NavAreaController, type NavPos, navItem } from '../../scripts/navArea.svelte.ts';
	import { play as playSound } from '../../scripts/audio.ts';
	import Icon from '../Icon/Icon.svelte';
	interface Props {
		children?: Snippet;
		label?: string | undefined;
		icon?: string | undefined;
		iconPosition?: 'left' | 'top' | undefined;
		iconSize?: string | undefined;
		noColorFilter?: boolean | undefined;
		badgeIcon?: string | undefined;
		alt?: string | undefined;
		selected?: boolean | undefined;
		pressed?: boolean | undefined;
		active?: boolean | undefined;
		disabled?: boolean | undefined;
		padding?: string | undefined;
		fontSize?: string | undefined;
		borderRadius?: string | undefined;
		width?: string | undefined;
		height?: string | undefined;
		onConfirm?: (() => void) | undefined;
		/** Offered every move while this button is selected; true when the button used the move itself. */
		onNavigate?: ((action: NavAction) => boolean) | undefined;
		/** Position in NavArea grid [x, y]. When set, registers with parent NavArea. */
		position?: NavPos | undefined;
		el?: HTMLElement | undefined;
	}
	let { children, label, icon, iconPosition = 'left', iconSize, noColorFilter = false, badgeIcon, alt = '', selected = false, pressed = false, active = false, disabled = false, padding = '2vh', fontSize = '2vh', borderRadius = '2vh', width, height, onConfirm, onNavigate, position, el = $bindable() }: Props = $props();
	const menuButtons = getContext<MenuButtonsContext | undefined>('menuButtons');
	const navArea = getContext<NavAreaController | undefined>('navArea');
	const buttonBar = getContext<ButtonBarContext | undefined>('buttonBar');
	const buttonBarPosition: NavPos | undefined = untrack(() => (position ? undefined : buttonBar?.nextPosition())); // Capture the buttonBar fallback once so we don't consume multiple positions on re-renders.
	let effectivePosition = $derived<NavPos | undefined>(position ?? buttonBarPosition); // Reactive effective position so dynamic `position` prop changes propagate to NavArea.
	let index = $state(-1);
	let isSelected = $derived(navArea && effectivePosition ? navArea.isSelected(effectivePosition) : menuButtons ? menuButtons.isSelected(index) : selected);
	let isPressed = $derived(navArea && effectivePosition ? navArea.isPressed(effectivePosition) : menuButtons ? menuButtons.isPressed(index) : pressed);

	// Both ways in have to honour `disabled`, not just the mouse. The registered
	// confirm is what Enter on a selected item calls, and it used to be `onConfirm`
	// straight through — so a button greyed out on screen still fired from the
	// keyboard. Anywhere `disabled` means "an operation is already in flight", that
	// was a second one started on top of the first.
	// Passed unconditionally, and reading both props at call time: the two consumers
	// only ever invoke it as `onConfirm?.()`, so an item that has one but does
	// nothing is the same to them as one that has none.
	function confirm(): void {
		if (!disabled) onConfirm?.();
	}

	function handleClick(): void {
		if (disabled) return;
		// Mirror keyboard: pressing Enter on a focused item plays the confirm sound via
		// areas.ts `dispatchAction('confirmUp')`. Mouse clicks on Button bypass that flow
		// (Button opts out of mouse delegation), so play the sound here for parity.
		playSound('confirm');
		if (menuButtons && index >= 0) {
			menuButtons.handleClick(index);
		} else if (onConfirm) {
			onConfirm();
		}
	}

	onMount(() => {
		if (navArea && effectivePosition)
			return navArea.register(
				Object.assign(
					navItem(
						() => effectivePosition,
						() => el,
						confirm,
						{ noDelegateMouse: true }
					),
					{ onNavigate: (action: NavAction) => onNavigate?.(action) ?? false }
				)
			);
		if (menuButtons) {
			const { index: idx, unregister } = menuButtons.register({ onConfirm: confirm });
			index = idx;
			return unregister;
		}
		return undefined;
	});
</script>

<style>
	.button {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 1vh;
		background-color: var(--secondary-background);
		color: var(--secondary-foreground);
		border: 0.4vh solid var(--secondary-softer-background);
		text-align: center;
		white-space: nowrap;
		transition: all 0.2s linear;
		backdrop-filter: blur(2vh);
		opacity: 0.6;
		box-sizing: border-box;
	}

	.button.icon-only {
		min-width: unset;
	}

	.button.icon-top {
		flex-direction: column;
	}

	.button.selected {
		background-color: var(--primary-background);
		color: var(--primary-foreground);
		border-color: var(--primary-foreground);
		box-shadow: 0 0 1.5vh var(--primary-foreground);
		font-weight: bold;
		opacity: 1;
		transform: scale(1.05);
	}

	.button.selected.pressed {
		transform: scale(1);
		background-color: var(--primary-softer-background);
	}

	.button.active {
		border-color: var(--color-success);
		box-shadow: 0 0 1.5vh var(--color-success);
		opacity: 1;
	}

	.button:hover:not(.selected) {
		background-color: var(--primary-background);
		color: var(--primary-foreground);
		border-color: var(--primary-foreground);
		box-shadow: 0 0 1.5vh var(--primary-foreground);
		opacity: 1;
	}

	/* Hover is CSS-only, so the icon's colorVariable (bound to the JS `isSelected` state) can't
	   follow it — recolor the masked icon to match the hovered text, same as the selected state.
	   !important overrides the inline background-color the Icon component sets from colorVariable. */
	.button:hover:not(.selected) :global(.icon-img),
	.button:hover:not(.selected) :global(.badge-img) {
		background-color: var(--primary-foreground) !important;
	}

	.button:active:not(.selected) {
		transform: scale(0.97);
	}
</style>

<!-- svelte-ignore a11y_click_events_have_key_events -- keyboard activation is handled centrally by the input system (keyboard.ts → areas.ts confirmUp → navArea.onConfirm), not via an element-level onkeydown which would double-fire on focused fullscreen items. -->
<div bind:this={el} class="button" class:selected={isSelected} class:pressed={isSelected && isPressed} class:active class:disabled class:icon-only={icon && !label && !children} class:icon-top={iconPosition === 'top'} style="padding: {padding}; font-size: {fontSize}; border-radius: {borderRadius}; min-width: {width ?? '16vh'};{height ? ` height: ${height};` : ''}" onclick={handleClick} role="button" aria-label={children ? label : !label && alt ? alt : undefined} tabindex="-1">
	{#if icon}
		<Icon img={icon} {alt} size={iconSize ?? fontSize} padding="0" colorVariable={isSelected ? '--primary-foreground' : '--disabled-foreground'} {noColorFilter} {badgeIcon} badgeColorVariable={isSelected ? '--primary-foreground' : '--disabled-foreground'} />
	{/if}
	{#if children}
		{@render children()}
	{:else if label}
		{label}
	{/if}
</div>
