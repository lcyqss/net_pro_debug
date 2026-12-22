import { createApp } from 'vue';
import App from './App.vue';
import { initThemeOnBoot } from './lib/theme';
import './style.css';

initThemeOnBoot();
createApp(App).mount('#app');
