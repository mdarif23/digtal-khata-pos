using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;

// Installed under a dedicated non-interactive identity. No command supplied
// by a caller, configuration file or remote request is executed.
sealed class ServiceHost : ServiceBase {
    readonly bool bridge;
    readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    readonly string profile;
    Process child;
    FileStream exclusive;
    volatile bool stopping;
    readonly object logLock = new object();

    ServiceHost(bool counter) {
        bridge=counter;
        ServiceName=counter?"ezPosBridge":"ezPosStore";
        CanShutdown=true;
        profile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"ezPos",ServiceName);
    }
    void Log(string line) {
        lock(logLock){
            var file=Path.Combine(profile,"service.log");
            if(File.Exists(file) && new FileInfo(file).Length>2*1024*1024){
                for(int i=4;i>=1;i--){
                    string src=i==1?file:file+"."+(i-1);
                    if(!File.Exists(src)) continue;
                    if(File.Exists(file+"."+i)) File.Delete(file+"."+i);
                    File.Move(src,file+"."+i);
                }
            }
            File.AppendAllText(file,DateTime.UtcNow.ToString("o")+" "+line+Environment.NewLine);
        }
    }
    protected override void OnStart(string[] unused) {
        exclusive=new FileStream(Path.Combine(profile,"instance.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
        var dir=Path.Combine(root,bridge?"bridge":"ezPosBackend");
        if(!File.Exists(Path.Combine(profile,bridge?"config.json":".env")))throw new InvalidOperationException("Profile unavailable");
        var info=new ProcessStartInfo(Path.Combine(root,"node.exe"),bridge?"bridge.mjs run":"dist/src/server.js");
        info.UseShellExecute=false;
        info.CreateNoWindow=true;
        info.WorkingDirectory=dir;
        info.RedirectStandardInput=true;
        info.RedirectStandardOutput=true;
        info.RedirectStandardError=true;
        info.EnvironmentVariables["EZPOS_SERVICE_HOST"]="1";
        info.EnvironmentVariables["EZPOS_BRIDGE_DATA_DIR"]=profile;
        info.EnvironmentVariables["DOTENV_CONFIG_PATH"]=Path.Combine(profile,".env");
        info.EnvironmentVariables["EZPOS_POS_DIST"]=Path.Combine(root,"pos","dist");
        info.EnvironmentVariables["EZPOS_RELEASE_VERSION"]=new DirectoryInfo(root).Name;
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("DATABASE_URL");
        info.EnvironmentVariables.Remove("EZPOS_PG_ADMIN_URL");
        child=new Process{StartInfo=info,EnableRaisingEvents=true};
        child.Exited+=delegate{
            if(!stopping){
                try{Log("unexpected exit "+child.ExitCode);}finally{Environment.Exit(1);}
            }
        };
        // Never forward arbitrary child output into service logs.
        child.OutputDataReceived+=delegate{};
        child.ErrorDataReceived+=delegate{};
        Log("starting");
        if(!child.Start())throw new InvalidOperationException("Startup failed");
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        Log("process started");
    }
    protected override void OnStop(){
        stopping=true;
        try{
            if(child!=null&&!child.HasExited){
                try{child.StandardInput.WriteLine("shutdown");child.StandardInput.Flush();}catch(IOException){}
                if(!child.WaitForExit(22000)){Log("shutdown timed out");child.Kill();child.WaitForExit(3000);}
            }
            Log("stopped");
        }finally{
            if(exclusive!=null)exclusive.Dispose();
            if(child!=null)child.Dispose();
        }
    }
    protected override void OnShutdown(){OnStop();}
    static int Main(string[] args){
        if(args.Length!=1||(args[0]!="bridge"&&args[0]!="store"))return 2;
        Run(new ServiceHost(args[0]=="bridge"));
        return 0;
    }
}
