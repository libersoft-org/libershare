import { type Component } from 'svelte';
import { derived, get } from 'svelte/store';
import { productName } from '@shared';
import { t, tt, currentLanguage, setLanguage, languages, getFlagURL } from './language.ts';
import { audioEnabled, setAudioEnabled, cursorSize, setCursorSize, type CursorSize, timeFormat, setTimeFormat, showSeconds, setShowSeconds } from './settings.ts';
import { footerPosition, setFooterPosition, playerSettings, setPlayerSetting, type PlayerSettings } from './settings.ts';
import { audioDevices, forgetDecodingFailures, loadAudioDevices, type AudioDevice } from './player.ts';
import { nativeBackend } from './ws-client.ts';
import { type FooterPosition } from './footerWidgets.ts';
import Items from '../pages/Products/Products.svelte';
import Categories from '../pages/Categories/Categories.svelte';
import Storage from '../pages/Storage/Storage.svelte';
import Download from '../pages/Download/Download.svelte';
import DownloadLISHCreate from '../pages/Download/DownloadLISHCreate.svelte';
import DownloadLISHImportFile from '../pages/Download/DownloadLISHImportFile.svelte';
import DownloadLISHImportWeb from '../pages/Download/DownloadLISHImportWeb.svelte';
import DownloadLISHImportJSON from '../pages/Download/DownloadLISHImportJSON.svelte';
import DownloadLISHExportAll from '../pages/Download/DownloadLISHExportAll.svelte';
import DownloadDetail from '../pages/Download/DownloadDetail.svelte';
import SettingsFooter from '../pages/Settings/SettingsFooter.svelte';
import SettingsDownload from '../pages/Settings/SettingsDownload.svelte';
import SettingsSystem from '../pages/Settings/SettingsSystem.svelte';
import SettingsTime from '../pages/Settings/SettingsTime.svelte';
import SettingsNetwork from '../pages/Settings/SettingsNetwork.svelte';
import LISHNetworkList from '../pages/Settings/SettingsLISHNetworkList.svelte';
import LISHNetworkImportFile from '../pages/Settings/SettingsLISHNetworkImportFile.svelte';
import LISHNetworkImportWeb from '../pages/Settings/SettingsLISHNetworkImportWeb.svelte';
import LISHNetworkImportJSON from '../pages/Settings/SettingsLISHNetworkImportJSON.svelte';
import SettingsIdentity from '../pages/Settings/SettingsIdentity.svelte';
import SettingsIdentityImportFile from '../pages/Settings/SettingsIdentityImportFile.svelte';
import SettingsIdentityImportWeb from '../pages/Settings/SettingsIdentityImportWeb.svelte';
import SettingsIdentityImportJSON from '../pages/Settings/SettingsIdentityImportJSON.svelte';
import SettingsBackupExport from '../pages/Settings/SettingsBackupExport.svelte';
import SettingsBackupImportFile from '../pages/Settings/SettingsBackupImportFile.svelte';
import SettingsBackupImportWeb from '../pages/Settings/SettingsBackupImportWeb.svelte';
import SettingsBackupImportJSON from '../pages/Settings/SettingsBackupImportJSON.svelte';
import SettingsFactoryReset from '../pages/Settings/SettingsFactoryReset.svelte';
import Network from '../pages/Network/Network.svelte';
import Help from '../pages/Help/Help.svelte';
import About from '../pages/About/About.svelte';
export type MenuAction = 'back' | 'restart' | 'shutdown' | 'quit';
export interface MenuItem {
	id: string;
	label?: string;
	icon?: string;
	iconPosition?: 'left' | 'top';
	iconSize?: string;
	noColorFilter?: boolean; // Don't apply color filter to icon (for colored icons like flags)
	submenu?: MenuItem[];
	component?: Component<any>;
	props?: Record<string, any>;
	action?: MenuAction;
	orientation?: 'horizontal' | 'vertical';
	onSelect?: () => void;
	/** Called when the item's submenu or page is entered. */
	onEnter?: () => void;
	selected?: () => boolean;
	hidden?: boolean; // Hidden from menu but navigable programmatically
}
export interface MenuStructure {
	title: string;
	items: MenuItem[];
}
/** One entry of a list of choices: marked when `selected`, and chosen (or switched) by `onSelect`. */
function choice(id: string, label: string, selected: () => boolean, onSelect: () => void): MenuItem {
	return { id, label, iconPosition: 'left', iconSize: '2vh', selected, onSelect };
}

function backItem(): MenuItem {
	return { id: 'back', label: tt('common.back'), iconPosition: 'left', iconSize: '2vh', icon: '/img/back.svg', action: 'back' };
}

// Sound formats a receiver can decode itself, as the player's setting names them.
const PASSTHROUGH_FORMATS: ReadonlyArray<readonly [string, string]> = [
	['ac3', 'AC-3'],
	['eac3', 'E-AC-3'],
	['dts', 'DTS'],
	['dts-hd', 'DTS-HD'],
	['truehd', 'TrueHD'],
];
// Languages a sound track can be preferred in; the app knows which track names go with each.
const AUDIO_LANGUAGES = ['cs', 'en', 'sk', 'de', 'fr', 'es', 'it', 'pl'];

/** How the app's player plays: decoding by the graphics card and where and how the sound goes. */
function playerSettingsMenu(devices: AudioDevice[]): MenuItem {
	const now = (): PlayerSettings => get(playerSettings);
	const languageName = new Intl.DisplayNames([get(currentLanguage)], { type: 'language' });
	return {
		id: 'player',
		label: tt('settings.player.title'),
		icon: '/img/play.svg',
		onEnter: loadAudioDevices,
		submenu: [
			{
				id: 'player-decoding',
				label: tt('settings.player.hardwareDecoding'),
				submenu: [
					choice(
						'player-decoding-auto',
						tt('common.yes'),
						() => now().hardwareDecoding === 'auto',
						() => setPlayerSetting('hardwareDecoding', 'auto')
					),
					choice(
						'player-decoding-off',
						tt('common.no'),
						() => now().hardwareDecoding === 'off',
						() => setPlayerSetting('hardwareDecoding', 'off')
					),
					choice('player-decoding-forget', tt('settings.player.forgetFailures'), () => false, forgetDecodingFailures),
					backItem(),
				],
			},
			{
				id: 'player-device',
				label: tt('settings.player.audioDevice'),
				submenu: [
					// The player lists "auto" itself; it is offered once, under the app's own name for it.
					choice(
						'player-device-auto',
						tt('settings.player.automatic'),
						() => now().audioDevice === 'auto',
						() => setPlayerSetting('audioDevice', 'auto')
					),
					...devices
						.filter(device => device.name !== 'auto')
						.map((device, index) =>
							choice(
								`player-device-${index}`,
								device.description || device.name,
								() => now().audioDevice === device.name,
								() => setPlayerSetting('audioDevice', device.name)
							)
						),
					backItem(),
				],
			},
			{
				id: 'player-speakers',
				label: tt('settings.player.speakers'),
				submenu: [
					...(['auto', 'stereo', '5.1', '7.1'] as const).map(speakers =>
						choice(
							`player-speakers-${speakers}`,
							speakers === 'auto' ? tt('settings.player.byDevice') : speakers === 'stereo' ? 'Stereo' : speakers,
							() => now().audioChannels === speakers,
							() => setPlayerSetting('audioChannels', speakers)
						)
					),
					backItem(),
				],
			},
			{
				id: 'player-passthrough',
				label: tt('settings.player.passthrough'),
				submenu: [
					...PASSTHROUGH_FORMATS.map(([format, name]) =>
						choice(
							`player-passthrough-${format}`,
							name,
							() => now().audioPassthrough.includes(format),
							() => setPlayerSetting('audioPassthrough', now().audioPassthrough.includes(format) ? now().audioPassthrough.filter(chosen => chosen !== format) : [...now().audioPassthrough, format])
						)
					),
					backItem(),
				],
			},
			{
				id: 'player-language',
				label: tt('settings.player.audioLanguage'),
				submenu: [
					choice(
						'player-language-file',
						tt('settings.player.fileChoice'),
						() => now().audioLanguage === '',
						() => setPlayerSetting('audioLanguage', '')
					),
					...AUDIO_LANGUAGES.map(code =>
						choice(
							`player-language-${code}`,
							languageName.of(code) ?? code,
							() => now().audioLanguage === code,
							() => setPlayerSetting('audioLanguage', code)
						)
					),
					backItem(),
				],
			},
			backItem(),
		],
	};
}

// Reactive menu structure - updates when language changes
export const menuStructure = derived([t, audioDevices], ([, $audioDevices]): MenuStructure => ({
	title: productName,
	items: [
		{
			id: 'library',
			label: tt('library.title'),
			icon: '/img/online.svg',
			component: Categories,
			submenu: [
				{
					id: 'video',
					label: 'Video',
					iconPosition: 'left',
					iconSize: '2vh',
					component: Items,
					props: {
						category: 'video',
					},
				},
				{
					id: 'software',
					label: 'Software',
					iconPosition: 'left',
					iconSize: '2vh',
					component: Items,
					props: {
						category: 'software',
					},
				},
				{
					id: 'back',
					label: tt('common.back'),
					icon: '/img/back.svg',
					iconPosition: 'left',
					iconSize: '2vh',
					action: 'back' as const,
				},
			],
		},
		{
			id: 'downloads',
			label: tt('downloads.title'),
			icon: '/img/download.svg',
			component: Download,
			submenu: [
				{
					id: 'create-lish',
					label: tt('common.createLISH'),
					icon: '/img/plus.svg',
					iconPosition: 'left',
					iconSize: '2vh',
					component: DownloadLISHCreate,
				},
				{
					id: 'import-lish',
					label: tt('common.import'),
					icon: '/img/download.svg',
					iconPosition: 'left',
					iconSize: '2vh',
					submenu: [
						{
							id: 'import-lish-file',
							label: tt('common.fromFile'),
							icon: '/img/directory.svg',
							component: DownloadLISHImportFile,
						},
						{
							id: 'import-lish-web',
							label: tt('common.fromWeb'),
							icon: '/img/online.svg',
							component: DownloadLISHImportWeb,
						},
						{
							id: 'import-lish-json',
							label: tt('lish.import.fromJSON'),
							icon: '/img/json.svg',
							component: DownloadLISHImportJSON,
						},
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				{
					id: 'export-all-lish',
					label: tt('common.exportAll'),
					icon: '/img/upload.svg',
					iconPosition: 'left',
					iconSize: '2vh',
					component: DownloadLISHExportAll,
				},
				{
					id: 'download-detail',
					component: DownloadDetail,
					hidden: true,
				},
				{
					id: 'back',
					label: tt('common.back'),
					icon: '/img/back.svg',
					iconPosition: 'left',
					iconSize: '2vh',
					action: 'back' as const,
				},
			],
		},
		{
			id: 'network',
			label: tt('network.title'),
			icon: '/img/network.svg',
			component: Network,
		},
		{
			id: 'localStorage',
			label: tt('localStorage.title'),
			icon: '/img/directory.svg',
			component: Storage,
		},
		{
			id: 'settings',
			label: tt('settings.title'),
			icon: '/img/settings.svg',
			orientation: 'horizontal' as const,
			submenu: [
				{
					id: 'system',
					label: tt('settings.system.title'),
					icon: '/img/system.svg',
					component: SettingsSystem,
				},
				{
					id: 'download',
					label: tt('downloads.title'),
					icon: '/img/download.svg',
					component: SettingsDownload,
				},
				{
					id: 'lishNetwork',
					label: tt('settings.lishNetwork.title'),
					icon: '/img/network.svg',
					component: LISHNetworkList,
					submenu: [
						{
							id: 'import-lishnet',
							label: tt('common.import'),
							icon: '/img/download.svg',
							submenu: [
								{
									id: 'import-lishnet-file',
									label: tt('common.fromFile'),
									icon: '/img/directory.svg',
									component: LISHNetworkImportFile,
								},
								{
									id: 'import-lishnet-web',
									label: tt('common.fromWeb'),
									icon: '/img/online.svg',
									component: LISHNetworkImportWeb,
								},
								{
									id: 'import-lishnet-json',
									label: tt('settings.lishNetworkImport.fromJSON'),
									icon: '/img/json.svg',
									component: LISHNetworkImportJSON,
								},
								{
									id: 'back',
									label: tt('common.back'),
									icon: '/img/back.svg',
									action: 'back' as const,
								},
							],
						},
					],
				},
				{
					id: 'identity',
					label: tt('settings.identity.title'),
					icon: '/img/person.svg',
					component: SettingsIdentity,
					submenu: [
						{
							id: 'import-identity',
							label: tt('common.import'),
							icon: '/img/download.svg',
							submenu: [
								{
									id: 'import-identity-file',
									label: tt('common.fromFile'),
									icon: '/img/directory.svg',
									component: SettingsIdentityImportFile,
								},
								{
									id: 'import-identity-web',
									label: tt('common.fromWeb'),
									icon: '/img/online.svg',
									component: SettingsIdentityImportWeb,
								},
								{
									id: 'import-identity-json',
									label: tt('common.fromJSON'),
									icon: '/img/json.svg',
									component: SettingsIdentityImportJSON,
								},
								{
									id: 'back',
									label: tt('common.back'),
									icon: '/img/back.svg',
									action: 'back' as const,
								},
							],
						},
					],
				},
				{
					id: 'language',
					label: tt('settings.language'),
					icon: '/img/language.svg',
					submenu: [
						...languages.map(lang => ({
							id: `lang-${lang.id}`,
							label: lang.nativeLabel,
							icon: getFlagURL(lang.id),
							noColorFilter: true,
							selected: (): boolean => get(currentLanguage) === lang.id,
							onSelect: (): void => setLanguage(lang.id),
						})),
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				{
					id: 'time',
					label: tt('settings.time.label'),
					icon: '/img/time.svg',
					submenu: [
						{
							id: 'time-system',
							label: tt('settings.time.title'),
							icon: '/img/time.svg',
							component: SettingsTime,
						},
						{
							id: 'time-format',
							label: tt('settings.time.format'),
							icon: '/img/time.svg',
							submenu: [
								{
									id: 'time-format-24',
									label: tt('settings.time.24hour'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(timeFormat) === true,
									onSelect: (): void => setTimeFormat(true),
								},
								{
									id: 'time-format-12',
									label: tt('settings.time.12hour'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(timeFormat) === false,
									onSelect: (): void => setTimeFormat(false),
								},
								{
									id: 'back',
									label: tt('common.back'),
									icon: '/img/back.svg',
									iconPosition: 'left',
									iconSize: '2vh',
									action: 'back' as const,
								},
							],
						},
						{
							id: 'time-seconds',
							label: tt('settings.time.showSeconds'),
							icon: '/img/time.svg',
							submenu: [
								{
									id: 'time-seconds-yes',
									label: tt('common.yes'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(showSeconds) === true,
									onSelect: (): void => setShowSeconds(true),
								},
								{
									id: 'time-seconds-no',
									label: tt('common.no'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(showSeconds) === false,
									onSelect: (): void => setShowSeconds(false),
								},
								{
									id: 'back',
									label: tt('common.back'),
									icon: '/img/back.svg',
									iconPosition: 'left',
									iconSize: '2vh',
									action: 'back' as const,
								},
							],
						},
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				{
					id: 'footer',
					label: tt('settings.footer'),
					icon: '/img/footer.svg',
					component: SettingsFooter,
					submenu: [
						{
							id: 'footer-position',
							label: tt('settings.footerPosition'),
							submenu: [
								{
									id: 'footer-pos-left',
									label: tt('settings.footerPositions.left'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(footerPosition) === 'left',
									onSelect: (): void => setFooterPosition('left' as FooterPosition),
								},
								{
									id: 'footer-pos-center',
									label: tt('settings.footerPositions.center'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(footerPosition) === 'center',
									onSelect: (): void => setFooterPosition('center' as FooterPosition),
								},
								{
									id: 'footer-pos-right',
									label: tt('settings.footerPositions.right'),
									iconPosition: 'left',
									iconSize: '2vh',
									selected: (): boolean => get(footerPosition) === 'right',
									onSelect: (): void => setFooterPosition('right' as FooterPosition),
								},
								{
									id: 'back',
									label: tt('common.back'),
									iconPosition: 'left',
									iconSize: '2vh',
									icon: '/img/back.svg',
									action: 'back' as const,
								},
							],
						},
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				{
					// Not `network` — a top-level `network` item (LISH network browsing) already exists.
					id: 'network-interfaces',
					label: tt('settings.network.title'),
					icon: '/img/ethernet.svg',
					component: SettingsNetwork,
				},
				{
					id: 'audio',
					label: tt('settings.audio'),
					icon: '/img/volume3.svg',
					submenu: [
						{
							id: 'audio-on',
							label: tt('common.yes'),
							iconPosition: 'left',
							iconSize: '2vh',
							selected: (): boolean => get(audioEnabled) === true,
							onSelect: (): void => setAudioEnabled(true),
						},
						{
							id: 'audio-off',
							label: tt('common.no'),
							iconPosition: 'left',
							iconSize: '2vh',
							selected: (): boolean => get(audioEnabled) === false,
							onSelect: (): void => setAudioEnabled(false),
						},
						{
							id: 'back',
							label: tt('common.back'),
							iconPosition: 'left',
							iconSize: '2vh',
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				// The settings of the app's own player; a browser plays with its own element.
				...(nativeBackend ? [playerSettingsMenu($audioDevices)] : []),
				{
					id: 'cursor',
					label: tt('settings.cursorSize.label'),
					icon: '/img/cursor2.svg',
					submenu: [
						{
							id: 'cursor-small',
							label: tt('settings.cursorSize.sizes.small'),
							iconPosition: 'left',
							iconSize: '2vh',
							selected: (): boolean => get(cursorSize) === 'small',
							onSelect: (): void => setCursorSize('small' as CursorSize),
						},
						{
							id: 'cursor-medium',
							label: tt('settings.cursorSize.sizes.medium'),
							iconPosition: 'left',
							iconSize: '2vh',
							selected: (): boolean => get(cursorSize) === 'medium',
							onSelect: (): void => setCursorSize('medium' as CursorSize),
						},
						{
							id: 'cursor-large',
							label: tt('settings.cursorSize.sizes.large'),
							iconPosition: 'left',
							iconSize: '2vh',
							selected: (): boolean => get(cursorSize) === 'large',
							onSelect: (): void => setCursorSize('large' as CursorSize),
						},
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							iconPosition: 'left',
							iconSize: '2vh',
							action: 'back' as const,
						},
					],
				},
				{
					id: 'backup',
					label: tt('settings.backup.title'),
					icon: '/img/save.svg',
					submenu: [
						{
							id: 'backup-export',
							label: tt('common.export'),
							icon: '/img/upload.svg',
							component: SettingsBackupExport,
						},
						{
							id: 'backup-import',
							label: tt('common.import'),
							icon: '/img/download.svg',
							submenu: [
								{
									id: 'backup-import-file',
									label: tt('common.fromFile'),
									icon: '/img/directory.svg',
									component: SettingsBackupImportFile,
								},
								{
									id: 'backup-import-web',
									label: tt('common.fromWeb'),
									icon: '/img/online.svg',
									component: SettingsBackupImportWeb,
								},
								{
									id: 'backup-import-json',
									label: tt('settings.lishNetworkImport.fromJSON'),
									icon: '/img/json.svg',
									component: SettingsBackupImportJSON,
								},
								{
									id: 'back',
									label: tt('common.back'),
									icon: '/img/back.svg',
									action: 'back' as const,
								},
							],
						},
						{
							id: 'back',
							label: tt('common.back'),
							icon: '/img/back.svg',
							action: 'back' as const,
						},
					],
				},
				{
					id: 'factory-reset',
					label: tt('settings.factoryReset.title'),
					icon: '/img/factory-reset.svg',
					component: SettingsFactoryReset,
				},
				{
					id: 'back',
					label: tt('common.back'),
					icon: '/img/back.svg',
					action: 'back' as const,
				},
			],
		},
		{
			id: 'help',
			label: tt('help.title'),
			icon: '/img/help.svg',
			component: Help,
		},
		{
			id: 'about',
			label: tt('about.title'),
			icon: '/img/info.svg',
			component: About,
		},
		{
			id: 'exit',
			label: tt('exit.title'),
			icon: '/img/exit.svg',
			orientation: 'horizontal' as const,
			submenu: [
				{
					id: 'restart',
					icon: '/img/restart.svg',
					label: tt('exit.restart.title'),
					action: 'restart' as const,
				},
				{
					id: 'shutdown',
					icon: '/img/power.svg',
					label: tt('exit.shutdown.title'),
					action: 'shutdown' as const,
				},
				{
					id: 'quit',
					label: tt('exit.quitApplication.title'),
					icon: '/img/exit.svg',
					action: 'quit' as const,
				},
				{
					id: 'back',
					label: tt('common.back'),
					icon: '/img/back.svg',
					action: 'back' as const,
				},
			],
		},
	],
}));

// Reactive confirm dialogs
export const confirmDialogs = derived(t, () => ({
	restart: {
		title: tt('exit.restart.title'),
		message: tt('exit.restart.message'),
		apiAction: 'restart',
		confirmLabel: tt('common.yes'),
		cancelLabel: tt('common.no'),
	},
	shutdown: {
		title: tt('exit.shutdown.title'),
		message: tt('exit.shutdown.message'),
		apiAction: 'shutdown',
		confirmLabel: tt('common.yes'),
		cancelLabel: tt('common.no'),
	},
	quit: {
		title: tt('exit.quitApplication.title'),
		message: tt('exit.quitApplication.message'),
		apiAction: 'quit',
		confirmLabel: tt('common.yes'),
		cancelLabel: tt('common.no'),
	},
}));
