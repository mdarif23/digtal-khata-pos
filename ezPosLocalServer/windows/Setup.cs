using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;
using System.Threading.Tasks;
using System.Drawing;

sealed class Setup : Form {
    readonly ComboBox role = new ComboBox();
    readonly Label status = new Label();
    readonly Button start = new Button();
    readonly string[] names = {"counter","server","combined"};
    readonly CheckBox machine = new CheckBox();
    static string Root(bool shared) {
        var kind=shared?Environment.SpecialFolder.ProgramFiles:Environment.SpecialFolder.LocalApplicationData;
        return Path.Combine(Environment.GetFolderPath(kind),"ezPos","releases");
    }
    static Stream Payload(string name) {
        var input = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
        if (input == null) throw new InvalidDataException("Missing role package");
        using (var hash = SHA256.Create()) {
            string actual = BitConverter.ToString(hash.ComputeHash(input)).Replace("-","");
            if (!String.Equals(actual, Release.Hash(name),StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Package verification failed");
        }
        input.Position=0;
        return input;
    }
    static void Extract(string name,string dir) {
        using(var input=Payload(name)) using(var archive=new ZipArchive(input,ZipArchiveMode.Read)){
            foreach(var entry in archive.Entries) {
                string path=Path.GetFullPath(Path.Combine(dir,entry.FullName));
                if(entry.FullName.Contains(":")||!path.StartsWith(dir+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Invalid component");
                if(entry.Name=="")continue;
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                entry.ExtractToFile(path,false);
            }
        }
    }
    static void Stage(string role,bool shared) {
        string root=Root(shared);
        string target=Path.Combine(root,Release.Version+"-"+role);
        if(Directory.Exists(target))throw new IOException("Already installed");
        string temp=Path.Combine(root,"pending-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        Extract(role,temp);
        // Service folders must exactly match the signed inventory.
        if(!shared)File.WriteAllText(Path.Combine(temp,"installed.role"),role);
        Directory.Move(temp,target);
    }
    Setup() {
        Text="ezPos · Windows setup";
        StartPosition=FormStartPosition.CenterScreen;
        ClientSize=new Size(530,320);
        Font=new Font("Segoe UI",10);
        var title=new Label{Text="Choose the role of this PC",AutoSize=true,Font=new Font("Segoe UI",16),Left=24,Top=18};
        role.SetBounds(24,67,480,36);
        role.DropDownStyle=ComboBoxStyle.DropDownList;
        role.Items.AddRange(new object[]{"Counter PC","Store server","Store server + counter"});
        role.SelectedIndex=0;
        machine.SetBounds(24,108,480,32);
        machine.Text="Stage for Windows services (administrator required)";
        status.SetBounds(24,149,480,92);
        status.Text="Installs verified components in a new version folder. Existing assignments, sales and service settings are preserved. Activation is separate.";
        start.SetBounds(315,253,189,44);
        start.Text="Install components";
        start.Click+=async delegate {
            bool shared=machine.Checked;
            if(shared) {
                var user=new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent());
                if(!user.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator)){
                    status.Text="Close setup and run the verified installer as administrator for service staging.";
                    return;
                }
            }
            start.Enabled=role.Enabled=machine.Enabled=false;
            string name=names[role.SelectedIndex];
            status.Text="Verifying and installing files…";
            try {
                await Task.Run(()=>Stage(name,shared));
                status.Text=shared?"Staged in Program Files. Use the service setup guide to prepare accounts and verify the store before activation.":"Components installed. Keep checkout closed until the service identity, branch and device checks pass.";
                start.Text="Installed";
            } catch {
                status.Text="Could not install. Check free space, package integrity and existing versions. Your current service has not been changed.";
                role.Enabled=start.Enabled=machine.Enabled=true;
            }
        };
        Controls.AddRange(new Control[]{title,role,machine,status,start});
        AcceptButton=start;
    }
    [STAThread] static int Main(string[] args) {
        if(args.Length==1 && args[0]=="--verify"){
            foreach(var name in new[]{"counter","server","combined"}) using(var input=Payload(name)) using(var zip=new ZipArchive(input)){
                if(zip.Entries.Count==0)return 2;
            }
            return 0;
        }
        if(Release.TestOnly)return 3;
        Application.EnableVisualStyles();
        Application.Run(new Setup());
        return 0;
    }
}
