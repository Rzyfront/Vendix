//! Pone dentro del `.exe` el ícono, los datos de versión y el manifiesto de Windows.

fn main() {
    println!("cargo:rerun-if-changed=windows.manifest");
    println!("cargo:rerun-if-changed=../../assets/vendix-print.ico");
    winresource::WindowsResource::new()
        .set_icon("../../assets/vendix-print.ico")
        .set_manifest_file("windows.manifest")
        .set("ProductName", "Vendix Print")
        .set("FileDescription", "Vendix Print")
        .set("CompanyName", "Vendix")
        .set_language(0x240A) // español (Colombia)
        .compile()
        .expect("no se pudieron incrustar los recursos de Windows");
}
