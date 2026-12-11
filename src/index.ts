import { defineComponent, h, PropType, provide } from 'vue'
import type { Resource, SpaceResource } from '@ownclouders/web-client'
import { AppWrapperRoute, defineWebApplication, useDownloadFile } from '@ownclouders/web-pkg'
import { useGettext } from 'vue3-gettext'
import ProcreateViewer from './App.vue'
import { DOWNLOAD_ORIGINAL } from './download'
import translations from '../l10n/translations.json'
import { setupProcreateThumbnails } from './thumbnails'

const applicationId = 'procreate-viewer'

/**
 * Gives the viewer oCIS's own file download, kept out of App.vue so the
 * local dev harness can run the viewer without oCIS.
 */
const ViewerWithDownload = defineComponent({
  name: 'ProcreateViewerRoute',
  // oCIS's app wrapper looks at the declared props to decide what to pass in
  props: {
    space: { type: Object as PropType<SpaceResource>, required: false, default: null },
    resource: { type: Object as PropType<Resource>, required: true }
  },
  setup(props) {
    const { downloadFile } = useDownloadFile()
    provide(DOWNLOAD_ORIGINAL, (space, file) => downloadFile(space, file))
    return () => h(ProcreateViewer, { space: props.space, resource: props.resource })
  }
})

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
        component: AppWrapperRoute(ViewerWithDownload, { applicationId }),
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
