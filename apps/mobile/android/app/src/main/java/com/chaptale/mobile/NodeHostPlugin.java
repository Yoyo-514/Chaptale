package com.chaptale.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 界面与进程内 Node 宿主之间的通道；包是 JSON 文本，这里不解释业务内容。 */
@CapacitorPlugin(name = "NodeHost")
public class NodeHostPlugin extends Plugin {

    private NodeHost host;

    @Override
    public void load() {
        host = NodeHost.start(getContext().getApplicationContext());
        host.setListener(line -> notifyListeners("packet", new JSObject().put("data", line)));
    }

    @PluginMethod
    public void connect(PluginCall call) {
        host.whenStarted(error -> {
            if (error == null) call.resolve();
            else call.reject(error);
        });
    }

    @PluginMethod
    public void send(PluginCall call) {
        host.send(call.getString("data"));
        call.resolve();
    }
}
