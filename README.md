# Buckets

A three-player browser game for phones. Each round, players secretly put coins into one of three buckets, then take turns picking a bucket to take coins from. Buckets double before they are paid out, shared buckets are split, and the first player to reach WIN_COINS coins wins.

## Run it

```
npm install
npm start
```

Open `http://localhost:3000`, or the network address the server prints, on up to three phones on the same Wi-Fi. One player creates a room and shares its 4-letter code; the others join with it. The room's creator can fill empty seats with bots.

## Rules

- Everyone starts with 1 coin.
- **Place:** choose a bucket and how many of your coins to put in it. Bets are secret.
- **Pick:** players pick a bucket to take coins from, in order of who had the most coins at the start of the round (ties are random). You can't pick the same bucket two rounds in a row.
- Every bucket doubles, and each chosen bucket is split evenly between the players who chose it (leftover coins are removed). Coins in a bucket nobody chose stay there for later rounds.
- **Bucket upgrades:** once players have put more than 10 coins into a bucket over the whole game, it becomes **silver** and gets 3 bonus coins every round. Past 30 coins put in, it becomes **golden** and gets 5 bonus coins every round. Bonus coins stay in the bucket until someone picks it. Doubled and bonus coins don't count toward upgrades.
- **The dragon:** once any player reaches 20 coins, a dragon appears for the rest of the game. Every round it lands on a random bucket, and at the end of the round it takes every coin in that bucket, so whoever picks it gets nothing.
- **Dragon hunt:** while the dragon is alive, the blue *Kill dragon* box lets each player put coins into a shared hunt fund (on top of their bucket bet). When the fund reaches 12 at the end of a round, the dragon is slain before it eats and doesn't return this game. If the hunt falls short, the fund is halved (rounded down). Everyone's contribution is shown after the bucket amounts.
- The first player to reach WIN_COINS coins wins.

## Files

- `server.js`: web server and game logic (rooms, rounds, bots)
- `public/`: the game page (`index.html`, `client.js`, `style.css`)
- `assets/`: sprites
- `screens/`: screen mockups
