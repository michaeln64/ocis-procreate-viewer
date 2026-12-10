import { AppWrapperRoute, defineWebApplication } from '@ownclouders/web-pkg'
import { useGettext } from 'vue3-gettext'
import ProcreateViewer from './App.vue'
import translations from '../l10n/translations.json'
import { setupProcreateThumbnails } from './thumbnails'

const applicationId = 'procreate-viewer'

export default defineWebApplication({
  setup() {
    const { $gettext } = useGettext()

    // Show embedded previews for .procreate files in the file list
    setupProcreateThumbnails()

    const routes = [
      {
        name: applicationId,
        path: '/:driveAliasAndItem(.*)?',
        // The viewer fetches only the parts of the file it needs itself
        component: AppWrapperRoute(ProcreateViewer, { applicationId }),
        meta: {
          authContext: 'hybrid',
          title: $gettext('Procreate Viewer'),
          patchCleanPath: true
        }
      }
    ]

    const appInfo = {
      name: $gettext('Procreate Viewer'),
      id: applicationId,
      icon: 'brush',
      iconFillType: 'line' as const,
      defaultExtension: 'procreate',
      extensions: [
        {
          extension: 'procreate',
          routeName: applicationId,
          label: () => $gettext('Open in Procreate Viewer')
        }
      ]
    }

    return {
      appInfo,
      routes,
      translations
    }
  }
})
