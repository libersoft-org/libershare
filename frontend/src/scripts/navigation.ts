import { writable, derived, get, type Writable, type Readable } from 'svelte/store';
import { menuStructure, type MenuItem, type MenuAction, type MenuStructure } from './menu.ts';
import { executeBackHandler } from './focus.ts';
import { t } from './language.ts';
// Breadcrumb item with source tracking
export interface BreadcrumbItem {
	label: string;
	source: 'home' | 'menu' | 'component';
}
// Unified breadcrumb store
const breadcrumbStore = writable<BreadcrumbItem[]>([]);
// Derived breadcrumb labels for display (with translated Home)
export const breadcrumbItems = derived([breadcrumbStore, t], ([$items, $t]) => [$t('common.home'), ...$items.map(item => item.label)]);
// Content scroll management
let contentElement: HTMLElement | null = null;
const confirmDialogStore = writable<ConfirmDialogState>({ visible: false, action: null });
// Global navigation store - set by createNavigation, used by components
let globalNavigate: ((id: string, label?: string, props?: Record<string, any>) => void) | null = null;
let globalNavigateBack: (() => void) | null = null;
let globalNavigateToAbsolutePath: ((pathIDs: string[], props?: Record<string, any>) => void) | null = null;
// Internal function to set menu breadcrumb (clears component items)
function setMenuBreadcrumb(items: string[]): void {
	breadcrumbStore.set(items.map(label => ({ label, source: 'menu' as const })));
}

// Public function for components to push breadcrumb items
export function pushBreadcrumb(item: string): void {
	breadcrumbStore.update(items => [...items, { label: item, source: 'component' as const }]);
	scrollContentToTop();
}

// Public function for components to pop their breadcrumb items
export function popBreadcrumb(): void {
	breadcrumbStore.update(items => {
		// Only pop component items, preserve menu items
		if (items.length === 0) return items;
		const last = items[items.length - 1]!;
		if (last.source === 'component') return items.slice(0, -1);
		return items;
	});
	scrollContentToTop();
}

// Reset all breadcrumbs
export function resetBreadcrumb(): void {
	breadcrumbStore.set([]);
}

// @deprecated - use setMenuBreadcrumb internally
export function setBreadcrumb(items: string[]): void {
	setMenuBreadcrumb(items);
}

export function setContentElement(element: HTMLElement): void {
	contentElement = element;
}

function getContentElement(): HTMLElement | null {
	// Fallback to DOM query if reference was lost (e.g. after HMR)
	if (!contentElement) contentElement = document.querySelector('[data-content-scroll]') as HTMLElement | null;
	return contentElement;
}

export function scrollContentToTop(): void {
	const el = getContentElement();
	if (!el) return;
	el.scrollTop = 0;
}

// Confirm dialog state
export interface ConfirmDialogState {
	visible: boolean;
	action: MenuAction | null;
}

export const confirmDialog = {
	subscribe: confirmDialogStore.subscribe,
};

export function showConfirmDialog(action: MenuAction): void {
	confirmDialogStore.set({ visible: true, action });
}

export function hideConfirmDialog(): void {
	confirmDialogStore.set({ visible: false, action: null });
}

export function navigateTo(id: string, label?: string, props?: Record<string, any>): void {
	if (globalNavigate) globalNavigate(id, label, props);
}

export function navigateBack(): void {
	if (globalNavigateBack) globalNavigateBack();
}

export function navigateToAbsolutePath(pathIDs: string[], props?: Record<string, any>): void {
	if (globalNavigateToAbsolutePath) globalNavigateToAbsolutePath(pathIDs, props);
}

// Helper to find menu item by path of IDs
function findItemByPath(structure: MenuStructure, pathIDs: string[]): MenuItem | null {
	let items: MenuItem[] = structure.items;
	let item: MenuItem | null = null;
	for (const id of pathIDs) {
		item = items.find((i: MenuItem) => i.id === id) ?? null;
		if (!item) return null;
		items = (item.submenu ?? []) as MenuItem[];
	}
	return item;
}

// Helper to get items at current path
function getItemsAtPath(structure: MenuStructure, pathIDs: string[]): MenuItem[] {
	if (pathIDs.length === 0) return structure.items;
	const item = findItemByPath(structure, pathIDs);
	return (item?.submenu ?? []) as MenuItem[];
}

export function createNavigation(): Navigation {
	// Store only IDs, not full items
	const pathIDs = writable<string[]>([]);
	const selectedID = writable<string | undefined>(undefined);
	const dynamicProps = writable<Record<string, any>>({});
	// Derived stores that react to both pathIDs and menuStructure changes
	const currentItems = derived([pathIDs, menuStructure], ([$pathIDs, $menuStructure]) => getItemsAtPath($menuStructure, $pathIDs));
	const currentItem = derived([pathIDs, menuStructure], ([$pathIDs, $menuStructure]) => ($pathIDs.length > 0 ? findItemByPath($menuStructure, $pathIDs) : null));
	const currentComponent = derived([currentItem, dynamicProps], ([$item, $dynProps]) => ($item && $item.component ? { ...$item, props: { ...$item.props, ...$dynProps } } : null));
	const currentTitle = derived([currentItem, menuStructure], ([$item, $menuStructure]) => ($item ? $item.label : $menuStructure.title));
	const currentOrientation = derived(currentItem, $item => $item?.orientation ?? 'horizontal');
	// A catalog refresh rebuilds the menu without navigating. Keep open subpages and custom titles.
	let previousPath: string[] | undefined;
	let previousLabels: string[] = [];
	derived([pathIDs, menuStructure], ([$pathIDs, $menuStructure]) => {
		const labels: string[] = [];
		let items: MenuItem[] = $menuStructure.items;
		for (const id of $pathIDs) {
			const item = items.find((i: MenuItem) => i.id === id);
			if (item) {
				labels.push(item.label || '');
				items = (item.submenu ?? []) as MenuItem[];
			}
		}
		if (previousPath !== $pathIDs || previousLabels.length !== labels.length) setMenuBreadcrumb(labels);
		else if (labels.some((label, index) => label !== previousLabels[index])) {
			breadcrumbStore.update(entries => entries.map((entry, index) => (entry.source === 'menu' && entry.label === previousLabels[index] ? { ...entry, label: labels[index]! } : entry)));
		}
		previousPath = $pathIDs;
		previousLabels = labels;
		return labels;
	}).subscribe(() => {}); // Subscribe to activate the derived store

	function navigate(id: string, customLabel?: string, props?: Record<string, any>): void {
		const items = get(currentItems);
		const item = items.find((i: MenuItem) => i.id === id);
		if (!item) return;
		if (item.action === 'back') {
			onBack();
			return;
		}
		// Check if this is a confirm action (restart, shutdown, quit)
		if (item.action && ['restart', 'shutdown', 'quit'].includes(item.action)) {
			showConfirmDialog(item.action);
			return;
		}
		// If item has onSelect callback, call it and navigate back
		if (item.onSelect) {
			item.onSelect();
			onBack();
			return;
		}
		// Navigate into submenu - find selected item if any
		dynamicProps.set(props ?? {});
		pathIDs.update(p => [...p, id]);
		scrollContentToTop();
		// If custom label provided, update breadcrumb with it
		if (customLabel) {
			breadcrumbStore.update(items => {
				const newItems = [...items];
				// Replace last item's label with custom label
				if (newItems.length > 0) newItems[newItems.length - 1] = { ...newItems[newItems.length - 1]!, label: customLabel };
				return newItems;
			});
		}
		const newItems = get(currentItems);
		const selectedItem = newItems.find((i: MenuItem) => i.selected?.());
		selectedID.set(selectedItem?.id);
	}

	function navigateBack(): void {
		const currentPathIDs = get(pathIDs);
		if (currentPathIDs.length > 0) {
			selectedID.set(currentPathIDs[currentPathIDs.length - 1]);
			dynamicProps.set({});
			pathIDs.update(p => p.slice(0, -1));
			scrollContentToTop();
		} else {
			const $menuStructure = get(menuStructure);
			const exitItem = $menuStructure.items.find(i => i.id === 'exit');
			if (exitItem) pathIDs.set(['exit']);
		}
	}

	function onBack(): void {
		// If there's a custom back handler on the stack, use it
		if (!executeBackHandler()) navigateBack();
	}

	function reset(): void {
		pathIDs.set([]);
		selectedID.set(undefined);
		dynamicProps.set({});
		resetBreadcrumb();
	}

	function navigateToAbsolute(ids: string[], props?: Record<string, any>): void {
		dynamicProps.set(props ?? {});
		pathIDs.set(ids);
		scrollContentToTop();
	}

	// Set global navigate function so components can use navigateTo()
	globalNavigate = navigate;
	globalNavigateBack = navigateBack;
	globalNavigateToAbsolutePath = navigateToAbsolute;

	return {
		path: pathIDs,
		selectedID,
		currentItems,
		currentComponent,
		currentTitle,
		currentOrientation,
		navigate,
		onBack,
		navigateBack,
		reset,
	};
}

// Active component to render, derived from the current menu item with merged dynamic props.
export interface NavigationComponent extends MenuItem {
	props: Record<string, any>;
}

// Public API returned by createNavigation().
export interface Navigation {
	path: Writable<string[]>;
	selectedID: Writable<string | undefined>;
	currentItems: Readable<MenuItem[]>;
	currentComponent: Readable<NavigationComponent | null>;
	currentTitle: Readable<string | undefined>;
	currentOrientation: Readable<'horizontal' | 'vertical'>;
	navigate: (id: string, customLabel?: string, props?: Record<string, any>) => void;
	onBack: () => void;
	navigateBack: () => void;
	reset: () => void;
}
