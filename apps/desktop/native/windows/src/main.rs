#[cfg(windows)]
mod chrome_registry;
#[cfg(any(windows, test))]
mod composition;
#[cfg(windows)]
mod desktop;
#[cfg(any(windows, test))]
mod geometry;
#[cfg(any(windows, test))]
mod held;
#[cfg(any(windows, test))]
mod inspection;
mod permits;
#[cfg(any(windows, test))]
mod protocol;
#[cfg(any(windows, test))]
mod safety;
#[cfg(any(windows, test))]
mod scheduler;
#[cfg(any(windows, test))]
mod timing;
#[cfg(any(windows, test))]
mod traversal;
#[cfg(windows)]
fn main() {
    let mut args = std::env::args_os().skip(1);
    if args
        .next()
        .is_some_and(|argument| argument == "--chrome-registry-inspect")
    {
        let host = args.next().and_then(|argument| argument.into_string().ok());
        let result = host
            .filter(|_| args.next().is_none())
            .and_then(|host| chrome_registry::inspect(&host));
        match result {
            Some(result) => println!("{result}"),
            None => {
                eprintln!("Expected --chrome-registry-inspect followed by a native host name.");
                std::process::exit(2);
            }
        }
        return;
    }
    desktop::run();
}
#[cfg(not(windows))]
fn main() {
    eprintln!("F5 computer control requires Windows.");
    std::process::exit(1);
}
