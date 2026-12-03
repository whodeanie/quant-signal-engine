import LiveClient from "./LiveClient";

export const metadata = {
  title: "Live signals",
  description:
    "What each strategy says about your watchlist right now, read from the latest daily close. Read only, no execution."
};

export default function LivePage() {
  return (
    <div className="pt-10">
      <LiveClient />
    </div>
  );
}
