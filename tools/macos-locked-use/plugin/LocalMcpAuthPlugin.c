/*
 * LocalMcpAuthPlugin.c
 *
 * STRICT FAIL-CLOSED ARCHITECTURAL PROTOTYPE ONLY.
 *
 * Security boundary:
 * - This bundle demonstrates the Apple Security.framework AuthorizationPlugin ABI
 *   (AuthorizationPluginCreate / MechanismInvoke) for offline compilation and
 *   feasibility evaluation.
 * - MechanismInvoke UNCONDITIONALLY returns kAuthorizationResultDeny so that
 *   system.login.screensaver (k-of-n: 1) immediately falls through to Apple's
 *   native use-login-window-ui authentication flow.
 * - This prototype NEVER unlocks macOS, NEVER bypasses login/Touch ID, NEVER
 *   reads unlock tickets, and NEVER opens privileged IPC channels.
 */

#include <Security/AuthorizationPlugin.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    const AuthorizationCallbacks *callbacks;
} LocalMcpPluginRecord;

typedef struct {
    const LocalMcpPluginRecord *plugin;
    AuthorizationEngineRef engine;
} LocalMcpMechanismRecord;

static OSStatus localmcp_plugin_destroy(AuthorizationPluginRef inPlugin) {
    if (inPlugin != NULL) {
        free(inPlugin);
    }
    return errAuthorizationSuccess;
}

static OSStatus localmcp_mechanism_create(
    AuthorizationPluginRef inPlugin,
    AuthorizationEngineRef inEngine,
    AuthorizationMechanismId mechanismId,
    AuthorizationMechanismRef *outMechanism
) {
    if (inPlugin == NULL || inEngine == NULL || outMechanism == NULL) {
        return errAuthorizationInternal;
    }
    (void)mechanismId;

    LocalMcpMechanismRecord *mech = (LocalMcpMechanismRecord *)calloc(1, sizeof(LocalMcpMechanismRecord));
    if (mech == NULL) {
        return errAuthorizationInternal;
    }
    mech->plugin = (const LocalMcpPluginRecord *)inPlugin;
    mech->engine = inEngine;
    *outMechanism = mech;
    return errAuthorizationSuccess;
}

static OSStatus localmcp_mechanism_invoke(AuthorizationMechanismRef inMechanism) {
    if (inMechanism == NULL) {
        return errAuthorizationInternal;
    }
    LocalMcpMechanismRecord *mech = (LocalMcpMechanismRecord *)inMechanism;
    if (mech->plugin == NULL || mech->plugin->callbacks == NULL || mech->plugin->callbacks->SetResult == NULL) {
        return errAuthorizationInternal;
    }

    /*
     * Fail-closed invariant:
     * Always deny in this prototype so macOS immediately falls through to
     * use-login-window-ui (Touch ID / password). Do NOT grant unlock here.
     */
    return mech->plugin->callbacks->SetResult(mech->engine, kAuthorizationResultDeny);
}

static OSStatus localmcp_mechanism_deactivate(AuthorizationMechanismRef inMechanism) {
    if (inMechanism == NULL) {
        return errAuthorizationInternal;
    }
    LocalMcpMechanismRecord *mech = (LocalMcpMechanismRecord *)inMechanism;
    if (mech->plugin == NULL || mech->plugin->callbacks == NULL || mech->plugin->callbacks->DidDeactivate == NULL) {
        return errAuthorizationInternal;
    }
    return mech->plugin->callbacks->DidDeactivate(mech->engine);
}

static OSStatus localmcp_mechanism_destroy(AuthorizationMechanismRef inMechanism) {
    if (inMechanism != NULL) {
        free(inMechanism);
    }
    return errAuthorizationSuccess;
}

static AuthorizationPluginInterface kLocalMcpPluginInterface = {
    kAuthorizationPluginInterfaceVersion,
    localmcp_plugin_destroy,
    localmcp_mechanism_create,
    localmcp_mechanism_invoke,
    localmcp_mechanism_deactivate,
    localmcp_mechanism_destroy
};

OSStatus AuthorizationPluginCreate(
    const AuthorizationCallbacks *callbacks,
    AuthorizationPluginRef *outPlugin,
    const AuthorizationPluginInterface **outPluginInterface
) {
    if (callbacks == NULL || outPlugin == NULL || outPluginInterface == NULL) {
        return errAuthorizationInternal;
    }
    if (callbacks->version < kAuthorizationCallbacksVersion) {
        return errAuthorizationInternal;
    }

    LocalMcpPluginRecord *plugin = (LocalMcpPluginRecord *)calloc(1, sizeof(LocalMcpPluginRecord));
    if (plugin == NULL) {
        return errAuthorizationInternal;
    }
    plugin->callbacks = callbacks;
    *outPlugin = plugin;
    *outPluginInterface = &kLocalMcpPluginInterface;
    return errAuthorizationSuccess;
}
